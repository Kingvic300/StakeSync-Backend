import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { NextFunction, Request, Response } from 'express';
import { isIP } from 'node:net';
import { Repository } from 'typeorm';
import { AuditService } from '../audit.service.js';
import { LogsService } from '../logs/logs.service.js';
import { requestInfo } from '../logs/request-logger.js';
import { PROBE, SCANNERS } from '../logs/security-monitor.js';
import { BlockedIp } from './blocked-ip.entity.js';
import { keysetPage } from '../../common/cursor.js';
import { conflict, notFound } from '../../common/errors.js';

const DAY = 24 * 3600_000;
/** How often each server re-reads the list, so a block or unblock made on another server applies. */
const REFRESH_MS = 60_000;
/** One "refused" log line per address per this long, so a scanner can't flood the log. */
const LOG_EVERY_MS = 10 * 60_000;

/**
 * Loopback, private, link-local and carrier-grade NAT ranges. Never blocked automatically: if the
 * proxy settings are ever wrong, every request seems to come from the proxy's own address, and
 * blocking it would lock everyone out.
 */
export function isInternal(ip: string) {
  const v = ip.replace(/^::ffff:/i, '').toLowerCase();
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (isIP(v) === 6) return v === '::1' || v === '::' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  return true; // not an address at all: never block on it
}

/**
 * What a block is keyed on. An IPv4 address written as IPv6 (::ffff:1.2.3.4) is the same address as the
 * plain one. An IPv6 visitor controls a whole /64, so the block covers that range: otherwise a new address
 * from it would walk straight past a block.
 */
export function blockKey(ip: string) {
  const v = ip.replace(/%.*$/, '').replace(/^::ffff:/i, '').toLowerCase();
  if (isIP(v) !== 6) return v;
  const [head = '', tail = ''] = v.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = v.includes('::') ? [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : v.split(':');
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/**
 * Addresses refused before any route runs. Kept in memory on every server (re-read each minute) so
 * the check costs nothing per request.
 */
@Injectable()
export class IpBlocklistService implements OnModuleInit, OnApplicationShutdown {
  private blocked = new Map<string, number | null>();
  private hits = new Map<string, number>();
  private lastLogged = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private readonly allowlist: string[];
  private readonly probeDays: number;

  constructor(
    @InjectRepository(BlockedIp) private readonly repo: Repository<BlockedIp>,
    private readonly logs: LogsService,
    private readonly audit: AuditService,
    config: ConfigService,
  ) {
    this.allowlist = config.get<string[]>('security.ipAllowlist') ?? [];
    this.probeDays = config.get<number>('security.probeBlockDays') ?? 30;
  }

  async onModuleInit() {
    await this.refresh().catch(() => undefined);
    this.timer = setInterval(() => void this.refresh().catch(() => undefined), REFRESH_MS);
    this.timer.unref();
  }

  async onApplicationShutdown() {
    clearInterval(this.timer);
    await this.flushHits().catch(() => undefined);
  }

  private async refresh() {
    await this.flushHits();
    const rows = await this.repo.find({ select: { ip: true, expiresAt: true } });
    this.blocked = new Map(rows.map((r) => [blockKey(r.ip), r.expiresAt?.getTime() ?? null]));
  }

  private async flushHits() {
    const batch = [...this.hits];
    this.hits.clear();
    for (const [ip, n] of batch) await this.repo.increment({ ip }, 'hits', n);
  }

  private allowed(ip: string) {
    return this.allowlist.some((a) => (a.endsWith('.') || a.endsWith(':') ? ip.startsWith(a) : ip === a));
  }

  isBlocked(address: string | undefined | null) {
    const ip = address ? blockKey(address) : null;
    if (!ip || !this.blocked.has(ip)) return false;
    const until = this.blocked.get(ip);
    return until === null || until! > Date.now();
  }

  /** Blocks an address the monitor caught probing or scanning. Internal and allowlisted addresses are never blocked. */
  async autoBlock(address: string | undefined | null, reason: string) {
    if (!address || isInternal(address) || this.allowed(address) || this.isBlocked(address)) return false;
    const ip = blockKey(address);
    const expiresAt = this.probeDays > 0 ? new Date(Date.now() + this.probeDays * DAY) : null;
    this.blocked.set(ip, expiresAt?.getTime() ?? null); // refuse the next request at once, before the write lands
    await this.repo.upsert({ ip, reason: reason.slice(0, 300), source: 'auto', expiresAt, createdById: null }, ['ip']);
    this.logs.security('ip_blocked', `Blocked ${ip}: ${reason}`, { ip }, { until: expiresAt?.toISOString() ?? 'never' }, 'error');
    return true;
  }

  // ---------- admin ----------

  async list(opts: { cursor?: string; limit?: unknown } = {}) {
    const { rows, next } = await keysetPage(this.repo.createQueryBuilder('b').where('TRUE'), { key: 'b.created_at', id: 'b.id', ...opts });
    const now = Date.now();
    const items = rows.map((r) => ({
      ip: r.ip,
      reason: r.reason,
      source: r.source,
      hits: r.hits + (this.hits.get(r.ip) ?? 0),
      at: r.createdAt.toISOString(),
      expiresAt: r.expiresAt?.toISOString() ?? null,
      active: !r.expiresAt || r.expiresAt.getTime() > now,
      locked: r.locked,
    }));
    return { items, next };
  }

  async block(adminId: string, address: string, reason: string, days?: number) {
    const ip = blockKey(address);
    if ((await this.repo.findOneBy({ ip }))?.locked) throw conflict('ip_locked', 'This address is locked and already blocked for good.');
    const expiresAt = days && days > 0 ? new Date(Date.now() + days * DAY) : null;
    await this.repo.upsert({ ip, reason: reason.slice(0, 300), source: 'admin', expiresAt, createdById: adminId }, ['ip']);
    this.blocked.set(ip, expiresAt?.getTime() ?? null);
    await this.audit.log(adminId, 'Blocked IP address', ip, reason, { until: expiresAt?.toISOString() ?? 'never' });
  }

  async unblock(adminId: string, address: string, reason: string) {
    const ip = blockKey(address);
    if ((await this.repo.findOneBy({ ip }))?.locked) throw conflict('ip_locked', 'This address is locked. A super admin has to unlock it before it can be unblocked.');
    await this.repo.delete({ ip });
    this.blocked.delete(ip);
    this.hits.delete(ip);
    await this.audit.log(adminId, 'Unblocked IP address', ip, reason);
  }

  /** Blocks the address for good and stops anyone unblocking it until a super admin unlocks it. */
  async lock(adminId: string, address: string, reason: string) {
    const ip = blockKey(address);
    const row = await this.repo.findOneBy({ ip });
    if (!row) throw notFound('blocked address');
    if (row.locked) return;
    await this.repo.update({ ip }, { locked: true, lockedById: adminId, expiresAt: null });
    this.blocked.set(ip, null);
    await this.audit.log(adminId, 'Locked blocked IP address', ip, reason);
  }

  /** Takes the lock off. The address stays blocked for good until someone unblocks it. */
  async unlock(adminId: string, address: string, reason: string) {
    const ip = blockKey(address);
    const row = await this.repo.findOneBy({ ip });
    if (!row) throw notFound('blocked address');
    if (!row.locked) return;
    await this.repo.update({ ip }, { locked: false, lockedById: null });
    await this.audit.log(adminId, 'Unlocked blocked IP address', ip, reason);
  }

  /**
   * The door. Express middleware that runs before helmet, body parsing, logging or any route:
   * refuses blocked addresses (403), and refuses probes for secrets and known scanners (404) on the
   * very first request, blocking the address for next time. Only a Map lookup and two regex tests
   * per request; the database write for a new block happens in the background.
   */
  middleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      const ip = req.ip;
      if (!this.isBlocked(ip)) {
        const path = (req.originalUrl ?? req.url ?? '').split('#')[0];
        const ua = String(req.headers['user-agent'] ?? '');
        const scanner = SCANNERS.test(ua);
        if (!scanner && !PROBE.test(path)) return next();
        const where = path.split('?')[0].slice(0, 120);
        if (scanner) this.logs.security('scanner', `Vulnerability scanner: ${ua.slice(0, 80)}`, requestInfo(req));
        else this.logs.security('probe', `Scanner probe for ${where}`, requestInfo(req));
        void this.autoBlock(ip, scanner ? `Vulnerability scanner (${ua.slice(0, 60)})` : `Probed ${where}`).catch(() => undefined);
        res.status(404).json({ code: 'not_found', message: 'Not found.' });
        return;
      }
      const key = blockKey(ip!);
      this.hits.set(key, (this.hits.get(key) ?? 0) + 1);
      const last = this.lastLogged.get(key) ?? 0;
      if (Date.now() - last > LOG_EVERY_MS) {
        this.lastLogged.set(key, Date.now());
        this.logs.security('blocked_request', `Refused a request from blocked address ${ip}`, requestInfo(req));
      }
      res.status(403).json({ code: 'blocked', message: 'Access from your network is blocked. Email stakesync2@gmail.com if you think this is a mistake.' });
    };
  }
}
