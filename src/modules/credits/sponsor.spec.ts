import { describe, expect, it } from 'vitest';
import { USDC } from '../../common/money.js';
import type { CreditEntry } from '../payments/entities/payment.entities.js';
import { CreditsService } from './credits.service.js';

/**
 * An in-memory ledger standing in for Postgres: enough of EntityManager for sponsoring and
 * refunding credit sponsor pools. `challenge` is the locked challenge row.
 */
function fakeDb(challenge: { status: string; ends_at: Date; sponsor_pool: bigint }, start: Partial<CreditEntry>[] = []) {
  const rows: Partial<CreditEntry>[] = [...start];
  const insert = (v: Partial<CreditEntry>) => {
    if (rows.some((r) => r.ref === v.ref)) return; // unique ref, like ON CONFLICT DO NOTHING
    rows.push(v);
  };
  const m = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.startsWith('SELECT status')) return [challenge];
      if (sql.startsWith('UPDATE challenges')) challenge.sponsor_pool += BigInt(params[0] as string);
      return [];
    },
    findOneBy: async (_: unknown, where: { ref: string }) => rows.find((r) => r.ref === where.ref) ?? null,
    findBy: async (_: unknown, where: { challengeId: string; kind: { value: string[] } }) =>
      rows.filter((r) => r.challengeId === where.challengeId && where.kind.value.includes(r.kind as string)),
    createQueryBuilder: (_?: unknown, __?: string) => {
      let bucket: string | undefined;
      let user: string | undefined;
      const qb = {
        insert: () => qb,
        into: () => qb,
        values: (v: Partial<CreditEntry>) => {
          insert(v);
          return qb;
        },
        orIgnore: () => qb,
        execute: async () => undefined,
        select: () => qb,
        where: (_s: string, p: { userId: string }) => {
          user = p.userId;
          return qb;
        },
        andWhere: (_s: string, p: { bucket: string }) => {
          bucket = p.bucket;
          return qb;
        },
        getRawOne: async () => ({
          sum: rows.filter((r) => r.userId === user && (!bucket || r.bucket === bucket)).reduce((s, r) => s + (r.amount ?? 0n), 0n).toString(),
        }),
      };
      return qb;
    },
  };
  const data = { transaction: async (fn: (x: typeof m) => Promise<unknown>) => fn(m) };
  const entries = { manager: m };
  const svc = new CreditsService(entries as never, data as never, { emit: () => true } as never);
  return { svc, rows, m };
}

const open = () => ({ status: 'live', ends_at: new Date(Date.now() + 86_400_000), sponsor_pool: 0n });
const bought = (userId: string, n: number): Partial<CreditEntry> => ({ userId, kind: 'purchase', amount: BigInt(n) * USDC, ref: `buy:${userId}`, bucket: 'bought' });

describe('credit sponsor pools', () => {
  it('takes the pool and fee from bought credits and adds only the pool to the challenge', async () => {
    const ch = open();
    const { svc, rows } = fakeDb(ch, [bought('org', 200)]);
    await svc.sponsor('org', 'c1', 100n * USDC, 5n * USDC, 'sponsor:c1:a');
    expect(ch.sponsor_pool).toBe(100n * USDC);
    expect(rows.filter((r) => r.userId === 'org').reduce((s, r) => s + r.amount!, 0n)).toBe(95n * USDC);
  });

  it('never takes the same contribution twice', async () => {
    const ch = open();
    const { svc } = fakeDb(ch, [bought('a', 50)]);
    await svc.sponsor('a', 'c1', 10n * USDC, 0n, 'sponsor:c1:x');
    await svc.sponsor('a', 'c1', 10n * USDC, 0n, 'sponsor:c1:x');
    expect(ch.sponsor_pool).toBe(10n * USDC);
  });

  it('refuses welcome credits, too little balance, and closed challenges', async () => {
    const welcomeOnly = fakeDb(open(), [{ userId: 'a', kind: 'welcome', amount: 100n * USDC, ref: 'w:a', bucket: 'welcome' }]);
    await expect(welcomeOnly.svc.sponsor('a', 'c1', 10n * USDC)).rejects.toMatchObject({ code: 'insufficient_credits' });
    const ended = fakeDb({ status: 'settling', ends_at: new Date(Date.now() - 1000), sponsor_pool: 0n }, [bought('a', 100)]);
    await expect(ended.svc.sponsor('a', 'c1', 10n * USDC)).rejects.toMatchObject({ code: 'sponsorship_closed' });
  });

  it('refunds every sponsor: pools only when nobody finished, pools and fees when cancelled', async () => {
    const ch = open();
    const { svc, rows, m } = fakeDb(ch, [bought('host', 100), bought('org', 100)]);
    await svc.sponsor('host', 'c1', 30n * USDC);
    await svc.sponsor('org', 'c1', 20n * USDC, 1n * USDC, 'sponsor:c1:o');
    const balance = (u: string) => rows.filter((r) => r.userId === u).reduce((s, r) => s + r.amount!, 0n);

    expect(await svc.refundSponsor('c1', false, m as never)).toBe(50n * USDC);
    expect(balance('host')).toBe(100n * USDC);
    expect(balance('org')).toBe(99n * USDC); // fee kept when nobody finished

    expect(await svc.refundSponsor('c1', true, m as never)).toBe(50n * USDC); // repeat: no double refund
    expect(balance('host')).toBe(100n * USDC);
    expect(balance('org')).toBe(100n * USDC); // fee back only on cancel
  });
});
