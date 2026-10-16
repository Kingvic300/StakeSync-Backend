import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicPost } from './clients/posts.js';

// Only the network call is faked; tag and day matching are the real functions.
const fetched: { post: PublicPost | null } = { post: null };
vi.mock('./clients/posts.js', async (orig) => ({ ...(await orig<typeof import('./clients/posts.js')>()), fetchPost: async () => fetched.post }));
const { ProofsService } = await import('./proofs.service.js');

const DAY = 86_400_000;
const start = new Date('2026-10-01T00:00:00Z');
const now = new Date(start.getTime() + 11 * DAY + 10 * 3600_000); // day 12, 10:00

function setup(opts: { post?: Partial<PublicPost>; cfg?: object; conn?: object | null; used?: object | null } = {}) {
  fetched.post = { platform: 'x', id: '1', url: 'https://x.com/ada/status/1', author: 'ada', authorId: '42', text: 'Day 12 of #100DaysOfCode', postedAt: new Date(now.getTime() - 3600_000), ...opts.post };
  const saved: object[] = [];
  const challenge = { id: 'c1', slug: 'c', providers: ['post'], startsAt: start, endsAt: new Date(start.getTime() + 100 * DAY), periodSecs: 86_400, periodCount: 100, verificationConfig: { post: { platforms: ['x', 'linkedin'], tag: '#100DaysOfCode', dayNumber: true, ...opts.cfg } } };
  const svc = new ProofsService(
    { findOneBy: async () => opts.used ?? null, create: (v: object) => v, save: async (v: object) => (saved.push(v), { ...v, id: 'p1', createdAt: now }) } as never,
    { findOneBy: async () => ({ id: 'part1' }) } as never,
    { findOneBy: async () => challenge } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { addSignal: async () => undefined } as never,
    {} as never,
    {} as never,
    {} as never,
    { findOneBy: async () => (opts.conn === undefined ? { externalId: '42', username: 'ada' } : opts.conn) } as never,
  );
  return { submit: () => svc.submitPost('u1', 'c', 'https://x.com/ada/status/1'), saved };
}

describe('daily post proof', () => {
  beforeEach(() => vi.useFakeTimers({ now }));
  afterEach(() => vi.useRealTimers());

  it('counts a post from the connected account, today, with the tag and day number', async () => {
    const { submit, saved } = setup();
    await expect(submit()).resolves.toMatchObject({ kind: 'post', status: 'auto_approved', day: 12 });
    expect(saved[0]).toMatchObject({ period: 11, payload: { platform: 'x', postId: '1' } });
  });

  it('says exactly what is wrong otherwise', async () => {
    await expect(setup({ post: { platform: 'tiktok' } }).submit()).rejects.toThrow(/X or LinkedIn, not TikTok/);
    await expect(setup({ conn: null }).submit()).rejects.toThrow(/Connect your X account first/);
    await expect(setup({ post: { authorId: '99', author: 'bob' } }).submit()).rejects.toThrow(/from bob/);
    await expect(setup({ post: { text: 'Day 12, coding' } }).submit()).rejects.toThrow(/#100DaysOfCode/);
    await expect(setup({ post: { text: 'Day 11 of #100DaysOfCode' } }).submit()).rejects.toThrow(/Day 12/);
    await expect(setup({ post: { postedAt: new Date(now.getTime() - 3 * DAY) } }).submit()).rejects.toThrow(/isn’t today/);
    await expect(setup({ used: { userId: 'u1' } }).submit()).rejects.toThrow(/already shared/);
    await expect(setup({ used: { userId: 'someone' } }).submit()).rejects.toThrow(/already been used/);
  });

  it('lets yesterday’s late post count in the first two hours of today', async () => {
    vi.setSystemTime(new Date(start.getTime() + 12 * DAY + 3600_000)); // day 13, 01:00
    const { submit, saved } = setup({ post: { postedAt: new Date(start.getTime() + 12 * DAY - 600_000) } }); // day 12, 23:50
    await expect(submit()).resolves.toMatchObject({ day: 12 });
    expect(saved[0]).toMatchObject({ period: 11 });
  });
});
