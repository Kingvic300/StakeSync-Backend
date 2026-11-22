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
  const cases = { open: vi.fn(async () => undefined) };
  const fx = { market: vi.fn(async () => null), last: vi.fn(async () => null), alert: vi.fn() };
  const s = new DepositsService(accounts as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, settings as never, notifications as never, data as never, fx as never, cases as never);
  return { s, store, urls, credited, cases };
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

  it('queues payments it cannot credit for a refund instead of only logging them', async () => {
    const xlm: HorizonPayment = { ...pay(4), id: 'op4', asset_type: 'native', asset_code: undefined, asset_issuer: undefined, amount: '12.5000000' };
    const { s, cases, credited } = setup([[pay(5, '999999'), xlm, pay(3)]]);
    await s.pollStellar();
    expect(credited.size).toBe(1);
    expect(cases.open).toHaveBeenCalledWith(expect.objectContaining({ provider: 'stellar', externalId: 'op5', asset: 'USDC', reason: expect.stringContaining('Unknown memo 999999') }));
    expect(cases.open).toHaveBeenCalledWith(expect.objectContaining({ provider: 'stellar', externalId: 'op4', asset: 'XLM', amount: '12.5000000', userId: 'u1' }));
  });

  it('keeps the cursor where it was when Horizon fails', async () => {
    const { s, store } = setup([], { account: ACCOUNT, token: 'pt9' });
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response('down', { status: 503 }));
    await s.pollStellar();
    expect(store.get('stellar_deposit_cursor')).toEqual({ account: ACCOUNT, token: 'pt9' });
  });
});
