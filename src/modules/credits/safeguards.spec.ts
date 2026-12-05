import { afterEach, describe, expect, it, vi } from 'vitest';
import { USDC } from '../../common/money.js';
import { BANK_HOLD_DAYS, CARD_HOLD_DAYS, heldCredits, holdDays } from './credits.service.js';
import { arrivalPrice, buyRateProblem, fresh, FX_MAX_AGE_MS, FxService, sellRateProblem } from './fx.service.js';
import { minorUnits, RefundCasesService } from './refund-cases.service.js';
import { transferReference, withdrawalFee, WithdrawalsService } from './withdrawals.service.js';

const DAY = 86_400_000;

describe('Hold on bought credits before withdrawal', () => {
  it('holds card payments 14 days, bank transfers 7, crypto not at all', () => {
    expect(CARD_HOLD_DAYS).toBe(14);
    expect(BANK_HOLD_DAYS).toBe(7);
    expect(holdDays('paystack:ss_1')).toBe(14);
    expect(holdDays('paystack-transfer:ss_1')).toBe(7); // bank transfer on the checkout page
    expect(holdDays('deposit:paystack:ref')).toBe(7);
    expect(holdDays('deposit:rubies:sess')).toBe(7);
    expect(holdDays('deposit:stellar:op1')).toBe(0);
    expect(holdDays('deposit:base:0xabc')).toBe(0);
    expect(holdDays('deposit:usdc:sig:addr')).toBe(0);
  });

  it('counts only purchases still inside their hold, and says when the last frees up', () => {
    const now = Date.UTC(2026, 10, 20);
    const rows = [
      { ref: 'paystack:a', amount: 10n * USDC, createdAt: new Date(now - 3 * DAY) }, // card, 11 days left
      { ref: 'paystack:b', amount: 4n * USDC, createdAt: new Date(now - 15 * DAY) }, // card, free
      { ref: 'deposit:rubies:c', amount: 5n * USDC, createdAt: new Date(now - 2 * DAY) }, // bank, 5 days left
      { ref: 'deposit:rubies:d', amount: 6n * USDC, createdAt: new Date(now - 8 * DAY) }, // bank, free
      { ref: 'deposit:stellar:e', amount: 50n * USDC, createdAt: new Date(now - 1 * DAY) }, // crypto, never held
    ];
    const { held, until } = heldCredits(rows, new Set(), now);
    expect(held).toBe(15n * USDC);
    expect(until).toEqual(new Date(now + 11 * DAY));
  });

  it("holds a new account's purchases for 5 hours, and not an account 10 days old or more", () => {
    const now = Date.UTC(2026, 10, 24, 12);
    const crypto = [{ ref: 'deposit:klyro:x', amount: 20n * USDC, createdAt: new Date(now - 3 * 3600_000) }];
    // Under 10 days old: bought 3 hours ago is still held until 5 hours have passed.
    const young = heldCredits(crypto, new Set(), now, 2 * DAY);
    expect(young.held).toBe(20n * USDC);
    expect(young.until).toEqual(new Date(now - 3 * 3600_000 + 5 * 3600_000));
    // Bought 6 hours ago: free.
    expect(heldCredits([{ ...crypto[0], createdAt: new Date(now - 6 * 3600_000) }], new Set(), now, 2 * DAY).held).toBe(0n);
    // 10 days old or more: no 5-hour hold, even for a fresh purchase.
    expect(heldCredits(crypto, new Set(), now, 10 * DAY).held).toBe(0n);
  });

  it("doesn't hold a purchase that was already taken back", () => {
    const now = Date.now();
    const { held, until } = heldCredits([{ ref: 'paystack:a', amount: 10n * USDC, createdAt: new Date(now - DAY) }], new Set(['paystack:a']), now);
    expect(held).toBe(0n);
    expect(until).toBeNull();
  });
});

describe('Withdrawal fee', () => {
  it('is 1.5% of the amount, at least 0.50 credits, never more than the amount', () => {
    expect(withdrawalFee(100n * USDC, 150, 0.5)).toBe(1_500_000n); // $100 → $1.50
    expect(withdrawalFee(10n * USDC, 150, 0.5)).toBe(500_000n); // $10 → 1.5% is $0.15, so the $0.50 minimum
    expect(withdrawalFee(300_000n, 150, 0.5)).toBe(300_000n); // never above the amount
    expect(withdrawalFee(100n * USDC, 0, 0)).toBe(0n);
  });
});

describe('Market rate guard', () => {
  it('blocks a buy rate more than 3% under market, and any rate when the feed is stale', () => {
    expect(buyRateProblem(1500, 1500)).toBeNull();
    expect(buyRateProblem(1455, 1500)).toBeNull(); // exactly 3% under
    expect(buyRateProblem(1454, 1500)).toBe('below_market');
    expect(buyRateProblem(2000, 1500)).toBeNull(); // over market is fine
    expect(buyRateProblem(1500, null)).toBe('feed_stale');
  });

  it('blocks a payout rate more than 3% over market', () => {
    expect(sellRateProblem(1545, 1500)).toBeNull();
    expect(sellRateProblem(1546, 1500)).toBe('above_market');
    expect(sellRateProblem(1000, 1500)).toBeNull();
    expect(sellRateProblem(1400, null)).toBe('feed_stale');
  });

  it('prices a bank transfer that already arrived at the market floor when the buy rate fell behind', () => {
    expect(arrivalPrice(1600, 1500)).toBe(1600);
    expect(arrivalPrice(1400, 1600)).toBe(1552); // 1600 less 3%
    expect(arrivalPrice(1400, null)).toBe(1400);
  });

  it('trusts a reading for 24 hours', () => {
    const now = Date.now();
    expect(fresh({ rate: 1500, fetchedAt: new Date(now - FX_MAX_AGE_MS + 1000).toISOString(), sourceUpdatedAt: null }, now)).toBe(true);
    expect(fresh({ rate: 1500, fetchedAt: new Date(now - FX_MAX_AGE_MS - 1000).toISOString(), sourceUpdatedAt: null }, now)).toBe(false);
    expect(fresh(null, now)).toBe(false);
  });

  describe('FxService', () => {
    afterEach(() => vi.restoreAllMocks());
    const service = (stored?: unknown) => {
      const store = new Map<string, unknown>(stored ? [['fx_usd_ngn', stored]] : []);
      const settings = { get: vi.fn(async (k: string) => store.get(k)), set: vi.fn(async (k: string, v: unknown) => void store.set(k, v)) };
      return { fx: new FxService(settings as never), store };
    };

    it('reads NGN from the feed and stores it', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ result: 'success', time_last_update_unix: 1_790_000_000, rates: { NGN: 1523.4 } }));
      const { fx, store } = service();
      expect(await fx.market()).toBe(1523.4);
      expect(store.get('fx_usd_ngn')).toMatchObject({ rate: 1523.4 });
    });

    it('keeps a fresh stored reading through an outage, and gives up once it is a day old', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('down', { status: 503 }));
      const recent = service({ rate: 1500, fetchedAt: new Date(Date.now() - 3600_000).toISOString(), sourceUpdatedAt: null });
      expect(await recent.fx.market()).toBe(1500);
      const old = service({ rate: 1500, fetchedAt: new Date(Date.now() - 2 * DAY).toISOString(), sourceUpdatedAt: null });
      expect(await old.fx.market()).toBeNull();
    });

    it('rejects an answer without a sensible NGN rate', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ result: 'success', rates: { NGN: 1 } }));
      await expect(service().fx.fetch()).rejects.toThrow();
    });
  });
});

describe('A paid transfer that Paystack later reverses', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.PAYSTACK_SECRET_KEY;
    delete process.env.PAYSTACK_ENABLED;
  });

  function setup(status: string, transferStatus: string) {
    const w = { id: 'w1', userId: 'u1', currency: 'NGN', status, credits: 20n * USDC, fee: 500_000n, payoutMinor: 2_900_000n, rate: '1500', payoutRef: transferReference('w1', 1), destination: { bankName: 'GTBank', accountNumber: '0123456789' } };
    const withdrawals = { findOneBy: vi.fn(async () => (['sending', 'paid'].includes(w.status) ? w : null)), update: vi.fn(async () => ({ affected: 1 })) };
    const inserted: Record<string, unknown>[] = [];
    const m = {
      update: vi.fn(async (_e: unknown, where: { status: string }, set: { status: string }) => (w.status === where.status ? ((w.status = set.status), { affected: 1 }) : { affected: 0 })),
      createQueryBuilder: () => {
        const qb = { insert: () => qb, into: () => qb, values: (v: Record<string, unknown>) => (inserted.push(v), qb), orIgnore: () => qb, execute: async () => ({ identifiers: [{}] }) };
        return qb;
      },
    };
    const data = { transaction: vi.fn(async (fn: (x: typeof m) => Promise<unknown>) => fn(m)) };
    const paystack = { call: vi.fn(async () => ({ status: transferStatus, reference: w.payoutRef, amount: 2_900_000 })) };
    const audit = { log: vi.fn(async () => undefined) };
    const notifications = { notify: vi.fn(async () => undefined) };
    const s = new WithdrawalsService(withdrawals as never, {} as never, {} as never, {} as never, {} as never, paystack as never, {} as never, audit as never, notifications as never, data as never, {} as never, {} as never as never);
    return { s, w, inserted, notifications };
  }

  it('returns the credits, fee included, and tells the person', async () => {
    const { s, w, inserted, notifications } = setup('paid', 'reversed');
    await s.checkTransfer(w.payoutRef);
    expect(w.status).toBe('reversed');
    expect(inserted).toEqual([expect.objectContaining({ userId: 'u1', kind: 'cashout_back', amount: 20n * USDC, ref: 'cashout_back:w1' })]);
    expect(notifications.notify).toHaveBeenCalledWith('u1', expect.objectContaining({ title: 'Your withdrawal came back' }));
    // Again: already reversed, nothing more.
    await s.checkTransfer(w.payoutRef);
    expect(inserted).toHaveLength(1);
  });

  it('leaves a paid transfer alone while Paystack still says success', async () => {
    const { s, w, inserted } = setup('paid', 'success');
    await s.checkTransfer(w.payoutRef);
    expect(w.status).toBe('paid');
    expect(inserted).toHaveLength(0);
  });
});

describe('Refund cases', () => {
  it('converts a case amount to its asset’s smallest unit', () => {
    expect(minorUnits('5000.00', 'NGN')).toBe(500_000n);
    expect(minorUnits('0.5', 'USDC')).toBe(500_000n);
    expect(minorUnits('12.5000000', 'XLM')).toBe(125_000_000n);
  });

  function setup(c: Record<string, unknown>) {
    const row = { id: 'rc1', provider: 'stellar', externalId: 'op9', amount: '3.000000', asset: 'USDC', sender: 'GSENDER', userId: 'u1', status: 'open', ...c };
    const inserted: { into: unknown; values: Record<string, unknown> }[] = [];
    const m = {
      update: vi.fn(async () => (row.status === 'open' ? ((row.status = 'resolved'), { affected: 1 }) : { affected: 0 })),
      createQueryBuilder: () => {
        let into: unknown;
        const qb = { insert: () => qb, into: (e: unknown) => ((into = e), qb), values: (v: Record<string, unknown>) => (inserted.push({ into, values: v }), qb), execute: async () => ({ identifiers: [{}] }) };
        return qb;
      },
    };
    const cases = { findOneBy: vi.fn(async () => row) };
    const data = { transaction: vi.fn(async (fn: (x: typeof m) => Promise<unknown>) => fn(m)) };
    const audit = { log: vi.fn(async () => undefined) };
    const notifications = { notify: vi.fn(async () => undefined) };
    const s = new RefundCasesService(cases as never, {} as never, audit as never, data as never, notifications as never);
    return { s, inserted, audit, notifications };
  }

  it('crediting records it like an automatic deposit, once', async () => {
    const { s, inserted, notifications } = setup({});
    await s.resolve('admin', 'rc1', 'credited', 'Memo typo, confirmed with member', undefined, 3);
    expect(inserted.map((i) => i.values)).toEqual([
      expect.objectContaining({ userId: 'u1', provider: 'stellar', externalId: 'op9', amountMinor: 3_000_000n, credits: 3n * USDC }),
      expect.objectContaining({ userId: 'u1', kind: 'purchase', bucket: 'bought', amount: 3n * USDC, ref: 'deposit:stellar:op9' }),
    ]);
    expect(notifications.notify).toHaveBeenCalledTimes(1);
    await expect(s.resolve('admin', 'rc1', 'credited', 'again', undefined, 3)).rejects.toMatchObject({ response: { code: 'already_resolved' } });
    expect(inserted).toHaveLength(2);
  });

  it('a refund needs its reference, and an unmatched deposit can’t be credited', async () => {
    await expect(setup({}).s.resolve('admin', 'rc1', 'refunded', 'Sent back')).rejects.toMatchObject({ response: { code: 'reference_required' } });
    await expect(setup({ userId: null }).s.resolve('admin', 'rc1', 'credited', 'Who?', undefined, 3)).rejects.toMatchObject({ response: { code: 'credits_required' } });
    const ok = setup({});
    await ok.s.resolve('admin', 'rc1', 'refunded', 'Sent back', 'abc123hash');
    expect(ok.inserted).toHaveLength(0);
    expect(ok.audit.log).toHaveBeenCalledWith('admin', 'Refunded deposit', 'u1', expect.any(String), expect.objectContaining({ reference: 'abc123hash' }));
  });
});
