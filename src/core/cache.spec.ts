import { CacheService } from './cache.service.js';

const cache = (cfg: Record<string, unknown> = {}) => new CacheService({ get: (k: string) => cfg[k] } as never);

/** A cache wired to a fake Redis that's connected and reports `stored` bytes in use. */
function withRedis(cfg: Record<string, unknown> = {}, stored = 0) {
  const c = cache(cfg);
  const data = new Map<string, Buffer>();
  let bw = 0;
  const redis = {
    status: 'ready',
    getBuffer: vi.fn(async (k: string) => data.get(k) ?? null),
    set: vi.fn(async (k: string, v: Buffer) => void data.set(k, v)),
    del: vi.fn(async () => 1),
    incrby: vi.fn(async (_k: string, n: number) => (bw += n)),
    expire: vi.fn(async () => 1),
    info: vi.fn(async () => `# Memory\nused_memory:${stored}\n`),
    quit: vi.fn(async () => 'OK'),
  };
  Object.assign(c as object, { redis });
  return { c, redis, data };
}

describe('CacheService', () => {
  it('loads a missing key once, even for many requests at the same time', async () => {
    const c = cache();
    const load = vi.fn(async () => Buffer.from('page bytes'));
    const got = await Promise.all([c.buffer('chunk:b:0', 60, load), c.buffer('chunk:b:0', 60, load), c.buffer('chunk:b:0', 60, load)]);
    expect(got.map((b) => b?.toString())).toEqual(['page bytes', 'page bytes', 'page bytes']);
    expect(await c.buffer('chunk:b:0', 60, load)).toEqual(Buffer.from('page bytes'));
    expect(load).toHaveBeenCalledOnce();
    expect(c.backend).toBe('memory');
  });

  it("doesn't cache a miss, so a book uploaded later is found", async () => {
    const c = cache();
    const load = vi.fn<() => Promise<Buffer | null>>().mockResolvedValueOnce(null).mockResolvedValueOnce(Buffer.from('now here'));
    expect(await c.buffer('k', 60, load)).toBeNull();
    expect((await c.buffer('k', 60, load))?.toString()).toBe('now here');
  });

  it('forgets entries when they expire, and on delete', async () => {
    const c = cache();
    const load = vi.fn(async () => Buffer.from('x'));
    await c.buffer('gone', -1, load);
    await c.buffer('gone', -1, load);
    expect(load).toHaveBeenCalledTimes(2);
    await c.json('k', 60, async () => ({ a: 1 }));
    await c.del('k');
    expect(await c.json('k', 60, async () => ({ a: 2 }))).toEqual({ a: 2 });
  });

  it('keeps book bytes out of Redis entirely', async () => {
    const { c, redis } = withRedis();
    await c.buffer('chunk:b:0', 60, async () => Buffer.alloc(10))
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.getBuffer).not.toHaveBeenCalled();
  });

  it('shares small JSON through Redis, and serves repeats from memory', async () => {
    const { c, redis, data } = withRedis();
    expect(await c.json('platform', 60, async () => ({ banner: 'hi' }))).toEqual({ banner: 'hi' });
    expect(data.get('ss:platform')?.toString()).toBe('{"banner":"hi"}');
    expect(redis.set).toHaveBeenCalledWith('ss:platform', expect.any(Buffer), 'EX', 60);
    await c.json('platform', 60, async () => ({ banner: 'changed' }));
    expect(redis.getBuffer).toHaveBeenCalledTimes(1); // the repeat came from memory
  });

  it('never stores a value bigger than the item limit in Redis', async () => {
    const { c, redis } = withRedis({ 'redis.maxItemBytes': 100 });
    await c.json('big', 60, async () => ({ text: 'x'.repeat(500) }));
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('stops using Redis for the day once the bandwidth budget is spent', async () => {
    const { c, redis } = withRedis({ 'redis.dailyBytes': 50 });
    await c.json('a', 60, async () => ({ text: 'x'.repeat(80) })); // counts ~90 bytes
    await (c as unknown as { report: () => Promise<void> }).report();
    redis.getBuffer.mockClear();
    redis.set.mockClear();
    expect(await c.json('b', 60, async () => ({ fresh: true }))).toEqual({ fresh: true });
    expect(redis.getBuffer).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('stops writing when Redis is nearly full, but still reads', async () => {
    const { c, redis } = withRedis({ 'redis.maxStoredBytes': 1000 }, 5000);
    await (c as unknown as { checkStored: () => Promise<void> }).checkStored();
    await c.json('k', 60, async () => ({ a: 1 }));
    expect(redis.getBuffer).toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });
});
