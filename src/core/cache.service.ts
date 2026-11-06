import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';

/** Keys are namespaced so one Redis can serve more than one environment. */
const PREFIX = 'ss:';
/** Each server's own memory: at most this many bytes, least recently used dropped first. */
const MEMORY_BYTES = 64 * 1024 * 1024;
/** A shared value is re-read from this server's memory for up to this long before asking Redis again. */
const LOCAL_SECS = 30;

type Entry = { value: Buffer; expires: number };

/**
 * Two layers. Every value lives in this server's memory (free, fast, gone on restart). Small JSON
 * values that every server asks for are also shared through Redis when REDIS_URL is set.
 *
 * Redis (Upstash free tier: 250 MB stored, 10 GB a month transferred) is kept inside its limits:
 * - only values up to REDIS_MAX_ITEM_BYTES go there; book pages and files never do;
 * - every entry expires within a day;
 * - bytes sent and received are counted per day across all servers; past REDIS_DAILY_BYTES the
 *   app stops using Redis until the next day (UTC);
 * - stored size is checked every 10 minutes; above REDIS_MAX_STORED_BYTES, nothing new is written.
 * Without Redis, or past a limit, everything keeps working from memory and the database.
 */
@Injectable()
export class CacheService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger('Cache');
  private readonly redis: Redis | null;
  private readonly memory = new Map<string, Entry>();
  private memoryBytes = 0;
  /** Loads in progress, so many requests for the same missing key load it once. */
  private readonly loading = new Map<string, Promise<Buffer | null>>();

  private readonly maxItem: number;
  private readonly dailyBytes: number;
  private readonly maxStored: number;
  /** Bytes moved to and from Redis today by this server, not yet added to the shared count. */
  private unreported = 0;
  private day = '';
  private overBudget = false;
  private full = false;
  private timers: NodeJS.Timeout[] = [];

  constructor(config: ConfigService) {
    const url = config.get<string>('redis.url');
    this.maxItem = config.get<number>('redis.maxItemBytes') ?? 64 * 1024;
    this.dailyBytes = config.get<number>('redis.dailyBytes') ?? 300 * 1024 * 1024;
    this.maxStored = config.get<number>('redis.maxStoredBytes') ?? 200 * 1024 * 1024;
    this.redis = url
      ? new Redis(url, {
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false, // fail fast to the database instead of queueing while Redis is away
          connectTimeout: 5_000,
        })
      : null;
    this.redis?.on('error', (e) => this.log.warn(`Redis unavailable, using memory and the database: ${e.message}`));
  }

  onModuleInit() {
    if (!this.redis) return;
    void this.report();
    void this.checkStored();
    this.timers = [setInterval(() => void this.report(), 30_000), setInterval(() => void this.checkStored(), 10 * 60_000)];
    for (const t of this.timers) t.unref();
  }

  async onApplicationShutdown() {
    for (const t of this.timers) clearInterval(t);
    await this.report();
    await this.redis?.quit().catch(() => undefined);
  }

  get backend() {
    return this.redis ? 'redis' : 'memory';
  }

  /** Whether Redis may be used right now. */
  private get shared() {
    return Boolean(this.redis) && this.redis!.status === 'ready' && !this.overBudget;
  }

  private today() {
    return new Date().toISOString().slice(0, 10);
  }

  /** Adds this server's traffic to the shared daily count, and reads the total back. */
  private async report() {
    if (!this.redis || this.redis.status !== 'ready') return;
    const day = this.today();
    if (day !== this.day) {
      this.day = day;
      this.overBudget = false;
    }
    const n = this.unreported;
    this.unreported = 0;
    try {
      const key = `${PREFIX}bw:${day}`;
      const total = await this.redis.incrby(key, n);
      if (n && total === n) await this.redis.expire(key, 3 * 24 * 3600);
      const was = this.overBudget;
      this.overBudget = total >= this.dailyBytes;
      if (this.overBudget && !was) this.log.warn(`Redis daily budget reached (${Math.round(total / 1048576)} MB): using memory only until tomorrow`);
    } catch {
      this.unreported += n;
    }
  }

  /** Stops new writes when the stored data nears the plan's limit. */
  private async checkStored() {
    if (!this.redis || this.redis.status !== 'ready') return;
    try {
      const info = await this.redis.info('memory');
      const used = Number(/used_memory:(\d+)/.exec(info)?.[1] ?? 0);
      const was = this.full;
      this.full = used >= this.maxStored;
      if (this.full && !was) this.log.warn(`Redis holds ${Math.round(used / 1048576)} MB: not writing new entries`);
    } catch {
      // Some hosts limit INFO; the size and expiry limits still keep it small.
    }
  }

  private count(bytes: number) {
    this.unreported += bytes;
  }

  // ---------- this server's memory ----------

  private memGet(key: string) {
    const e = this.memory.get(key);
    if (!e) return null;
    if (e.expires < Date.now()) {
      this.drop(key);
      return null;
    }
    // Most recently used goes last.
    this.memory.delete(key);
    this.memory.set(key, e);
    return e.value;
  }

  private memSet(key: string, value: Buffer, ttlSecs: number) {
    if (value.length > MEMORY_BYTES / 4) return; // one huge entry shouldn't push out everything else
    this.drop(key);
    this.memory.set(key, { value, expires: Date.now() + ttlSecs * 1000 });
    this.memoryBytes += value.length;
    for (const k of this.memory.keys()) {
      if (this.memoryBytes <= MEMORY_BYTES) break;
      this.drop(k);
    }
  }

  private drop(key: string) {
    const e = this.memory.get(key);
    if (!e) return;
    this.memoryBytes -= e.value.length;
    this.memory.delete(key);
  }

  private once(key: string, load: () => Promise<Buffer | null>) {
    let pending = this.loading.get(key);
    if (!pending) {
      pending = load().finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    return pending;
  }

  /**
   * Large bytes (book chunks and files): this server's memory only, never Redis, so they cost no
   * Redis storage or bandwidth. `null` from the loader isn't cached.
   */
  async buffer(key: string, ttlSecs: number, load: () => Promise<Buffer | null>): Promise<Buffer | null> {
    const hit = this.memGet(key);
    if (hit) return hit;
    return this.once(key, async () => {
      const v = await load();
      if (v) this.memSet(key, v, ttlSecs);
      return v;
    });
  }

  /**
   * Small JSON every server asks for (public lists, book details). Memory first, then Redis, then
   * the loader. `null` from the loader isn't cached.
   */
  async json<T>(key: string, ttlSecs: number, load: () => Promise<T | null>): Promise<T | null> {
    const local = this.memGet(key);
    if (local) return JSON.parse(local.toString('utf8')) as T;
    const raw = await this.once(key, async () => {
      if (this.shared) {
        try {
          const hit = await this.redis!.getBuffer(PREFIX + key);
          if (hit) {
            this.count(hit.length + key.length);
            this.memSet(key, hit, Math.min(ttlSecs, LOCAL_SECS));
            return hit;
          }
        } catch {
          // Redis away: load it.
        }
      }
      const v = await load();
      if (v === null || v === undefined) return null;
      const buf = Buffer.from(JSON.stringify(v));
      this.memSet(key, buf, Math.min(ttlSecs, LOCAL_SECS));
      if (this.shared && !this.full && buf.length <= this.maxItem) {
        this.count(buf.length + key.length);
        await this.redis!.set(PREFIX + key, buf, 'EX', Math.min(ttlSecs, 24 * 3600)).catch(() => undefined);
      }
      return buf;
    });
    return raw ? (JSON.parse(raw.toString('utf8')) as T) : null;
  }

  async del(...keys: string[]) {
    if (!keys.length) return;
    for (const k of keys) this.drop(k);
    if (this.redis?.status === 'ready') await this.redis.del(...keys.map((k) => PREFIX + k)).catch(() => undefined);
  }
}
