import { afterEach, describe, expect, it, vi } from 'vitest';
import { DepositsService } from './deposits.service.js';
import { STELLAR_USDC_ISSUER, type HorizonPayment } from './stellar-deposits.js';

const ACCOUNT = 'GCBTZNFG23ZGMFRFQFAS3ZZD4C4767GFBHZG7XBAR3OE5PZOECED2YGX';

const pay = (n: number, memo = '100001'): HorizonPayment => ({
  id: `op${n}`,
  paging_token: `pt${n}`,
  type: 'payment',
  to: ACCOUNT,
  from: 'GSENDER',
  amount: '1.0000000',
  asset_type: 'credit_alphanum4',
  asset_code: 'USDC',
  asset_issuer: STELLAR_USDC_ISSUER,
  transaction_successful: true,
  transaction: { memo_type: 'id', memo },
});

/** A deposits service whose Horizon serves `pages` in order, with memo 100001 belonging to u1. */
function setup(pages: HorizonPayment[][], cursor?: { account: string; token: string }) {
  process.env.STELLAR_DEPOSIT_ACCOUNT = ACCOUNT;
  const store = new Map<string, unknown>(cursor ? [['stellar_deposit_cursor', cursor]] : []);
  const settings = { get: vi.fn(async (k: string) => store.get(k)), set: vi.fn(async (k: string, v: unknown) => void store.set(k, v)) };
  const accounts = { find: vi.fn(async () => [{ userId: 'u1', provider: 'stellar', address: 'memo:100001' }]) };
  const credited = new Set<string>();
  const qb = (externalId?: string) => ({
    insert: () => qb(externalId),
    into: () => qb(externalId),
    values: (v: { externalId?: string }) => qb(v.externalId ?? externalId),
    orIgnore: () => qb(externalId),
    execute: async () => {
      if (!externalId) return { identifiers: [{}] };
      if (credited.has(externalId)) return { identifiers: [] };
      credited.add(externalId);
      return { identifiers: [{ id: externalId }] };
    },
  });
  const data = { transaction: vi.fn(async (fn: (m: unknown) => Promise<unknown>) => fn({ createQueryBuilder: () => qb() })) };
  const notifications = { notify: vi.fn(async () => undefined) };
  const urls: string[] = [];
  let i = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    urls.push(String(url));
    return Response.json({ _embedded: { records: pages[i++] ?? [] } });
  });
  const s = new DepositsService(accounts as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, settings as never, notifications as never, data as never);
  return { s, store, urls, credited };
}

describe('Stellar deposit scan', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  it('first run reads the latest page and remembers the newest payment', async () => {
    const { s, store, urls } = setup([[pay(3), pay(2)]]);
    const got = await s.pollStellar();
    expect(got.get('u1')).toBe(2_000_000n);
    expect(urls[0]).toContain('order=desc');
    expect(store.get('stellar_deposit_cursor')).toEqual({ account: ACCOUNT, token: 'pt3' });
  });

  it('then reads everything after the cursor, oldest first, across pages', async () => {
    const full = Array.from({ length: 200 }, (_, k) => pay(10 + k));
    const { s, store, urls, credited } = setup([full, [pay(500)]], { account: ACCOUNT, token: 'pt9' });
    const got = await s.pollStellar();
    expect(urls[0]).toContain('order=asc&cursor=pt9');
    expect(urls[1]).toContain('cursor=pt209');
    expect(credited.size).toBe(201);
    expect(got.get('u1')).toBe(201_000_000n);
    expect(store.get('stellar_deposit_cursor')).toEqual({ account: ACCOUNT, token: 'pt500' });
  });

  it('keeps the cursor where it was when Horizon fails', async () => {
    const { s, store } = setup([], { account: ACCOUNT, token: 'pt9' });
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response('down', { status: 503 }));
    await s.pollStellar();
    expect(store.get('stellar_deposit_cursor')).toEqual({ account: ACCOUNT, token: 'pt9' });
  });
});
