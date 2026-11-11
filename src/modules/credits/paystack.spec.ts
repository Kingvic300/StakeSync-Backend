import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { USDC } from '../../common/money.js';
import { creditsFor, eventReference, PaystackService, validSignature } from './paystack.service.js';

describe('Paystack credit top-ups', () => {
  it('turns the amount paid into credits at the set price, rounding down', () => {
    // ₦1,600 per credit = 160,000 kobo.
    expect(creditsFor(1_600_000n, 160_000n)).toBe(10_000_000n); // ₦16,000 → 10 credits
    expect(creditsFor(1_000n, 160_000n)).toBe(6_250n); // ₦10 → 0.00625 credits
    expect(creditsFor(500n, 100n)).toBe(5_000_000n); // $5 at $1 per credit
  });

  it('accepts only the exact HMAC-SHA512 of the raw body', () => {
    const raw = Buffer.from('{"event":"charge.success","data":{"reference":"ss_1"}}');
    const sig = createHmac('sha512', 'sk_test').update(raw).digest('hex');
    expect(validSignature(raw, sig, 'sk_test')).toBe(true);
    expect(validSignature(raw, sig, 'other')).toBe(false);
    expect(validSignature(Buffer.from(raw.toString().replace('ss_1', 'ss_2')), sig, 'sk_test')).toBe(false);
    expect(validSignature(raw, undefined, 'sk_test')).toBe(false);
    expect(validSignature(raw, 'short', 'sk_test')).toBe(false);
  });
});

describe('Paystack settlement against the recorded purchase (audit H4, M1)', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test';
    process.env.PAYSTACK_ENABLED = 'true';
    process.env.PAYSTACK_CURRENCY = 'NGN';
    process.env.CREDIT_PRICE = '1600';
  });
  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  /** Paystack's verify endpoint returns `tx`; the purchase was for 10 credits at ₦1,600. */
  function setup(tx: Record<string, unknown> | null, status = 'pending') {
    const purchase = { id: 'p1', userId: 'u1', reference: 'ss_ref123', currency: 'NGN', amountMinor: 1_600_000n, credits: 10n * USDC, status, createdAt: new Date() };
    const updates: unknown[][] = [];
    const purchases = {
      findOneBy: vi.fn(async ({ reference }: { reference: string }) => (reference === purchase.reference ? purchase : null)),
      update: vi.fn(async (...a: unknown[]) => (updates.push(a), { affected: 1 })),
    };
    const added: unknown[][] = [];
    const credits = { add: vi.fn(async (...a: unknown[]) => void added.push(a)) };
    // `status` is a plain value or an In(...) operator.
    const matches = (want: unknown) => (want && typeof want === 'object' && '_value' in want ? (want as { _value: string[] })._value.includes(purchase.status) : purchase.status === want);
    const m = { update: vi.fn(async (_e: unknown, where: { status: unknown }) => ({ affected: matches(where.status) ? ((purchase.status = 'paid'), 1) : 0 })) };
    const data = { transaction: vi.fn(async (fn: (x: typeof m) => Promise<unknown>) => fn(m)) };
    const logs = { security: vi.fn() };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      tx ? Response.json({ status: true, data: { reference: purchase.reference, ...tx } }) : Response.json({ status: false, message: 'down' }, { status: 502 }),
    );
    const events = { emit: vi.fn() };
    const s = new PaystackService(credits as never, { get: () => '' } as never, logs as never, data as never, {} as never, purchases as never, events as never);
    return { s, purchase, added, updates, logs, events };
  }

  const ok = { status: 'success', amount: 1_600_000, currency: 'NGN', metadata: { userId: 'u1' } };

  it('credits the quoted amount once, however often it is checked', async () => {
    const { s, added } = setup(ok);
    expect(await s.settle('ss_ref123', 'u1')).toEqual({ status: 'success', credits: 10 });
    expect(await s.settle('ss_ref123')).toEqual({ status: 'success', credits: 10 });
    expect(added).toHaveLength(1);
    expect(added[0].slice(0, 4)).toEqual(['u1', 'purchase', 10n * USDC, 'paystack:ss_ref123']);
  });

  it('marks a checkout paid by bank transfer, so it is held 7 days instead of 14', async () => {
    const { s, added } = setup({ ...ok, channel: 'bank_transfer' });
    await s.settle('ss_ref123');
    expect(added[0][3]).toBe('paystack-transfer:ss_ref123');
  });

  // The last column: whether the buyer's account is flagged for tampering. Underpaying or switching
  // currency means their checkout was altered; overpaying harms nobody, and an owner mismatch can't
  // say which account did it.
  it.each([
    ['underpaid', { ...ok, amount: 800_000 }, true],
    ['overpaid', { ...ok, amount: 3_200_000 }, false],
    ['wrong currency', { ...ok, currency: 'USD' }, true],
    ['someone else in the metadata', { ...ok, metadata: { userId: 'u2' } }, false],
  ])('credits nothing when %s, and logs it', async (_, tx, flagsBuyer) => {
    const { s, added, updates, logs, events } = setup(tx);
    await expect(s.settle('ss_ref123')).rejects.toMatchObject({ response: { code: 'payment_mismatch' } });
    expect(added).toHaveLength(0);
    expect(updates[0][1]).toMatchObject({ status: 'mismatch' });
    expect(logs.security).toHaveBeenCalledWith('payment_mismatch', expect.any(String), {}, expect.anything(), 'error');
    if (flagsBuyer) expect(events.emit).toHaveBeenCalledWith('account.tampering', expect.objectContaining({ userId: 'u1', event: 'payment_mismatch' }));
    else expect(events.emit).not.toHaveBeenCalled();
  });

  it('ignores references we never issued and other people checking yours', async () => {
    const { s, added } = setup(ok);
    await expect(s.settle('ss_unknown1')).rejects.toMatchObject({ response: { code: 'not_found' } });
    await expect(s.settle('ss_ref123', 'u2')).rejects.toMatchObject({ response: { code: 'not_found' } });
    expect(added).toHaveLength(0);
  });

  it('leaves an unpaid checkout pending', async () => {
    const { s, added } = setup({ ...ok, status: 'ongoing' });
    expect(await s.settle('ss_ref123')).toEqual({ status: 'pending' });
    expect(added).toHaveLength(0);
  });

  const signed = (body: object) => {
    const raw = Buffer.from(JSON.stringify(body));
    return [raw, createHmac('sha512', 'sk_test').update(raw).digest('hex')] as const;
  };

  it('webhook: fails when Paystack is unreachable so it retries, but acknowledges permanent problems', async () => {
    const down = setup(null);
    await expect(down.s.webhook(...signed({ event: 'charge.success', data: { reference: 'ss_ref123' } }))).rejects.toMatchObject({ status: 502 });
    const unknown = setup(ok);
    await expect(unknown.s.webhook(...signed({ event: 'charge.success', data: { reference: 'ss_nobody1' } }))).resolves.toEqual({ received: true });
    await expect(unknown.s.webhook(Buffer.from('{}'), 'forged')).rejects.toMatchObject({ status: 401 });
    expect(unknown.added).toHaveLength(0);
  });
});

describe('Paystack reconciliation', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  it('expires a checkout that has kept failing for 48 hours, so it stops crowding the queue', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test';
    process.env.PAYSTACK_ENABLED = 'true';
    const old = { id: 'p1', reference: 'ss_old1', createdAt: new Date(Date.now() - 49 * 3600_000) };
    const recent = { id: 'p2', reference: 'ss_new1', createdAt: new Date(Date.now() - 3600_000) };
    const purchases = { find: vi.fn(async () => [old, recent]), update: vi.fn(async () => ({ affected: 1 })) };
    const s = new PaystackService({} as never, {} as never, {} as never, {} as never, {} as never, purchases as never);
    vi.spyOn(s, 'settle').mockRejectedValue(new Error('down'));
    await s.reconcile();
    expect(purchases.update).toHaveBeenCalledTimes(1);
    expect(purchases.update).toHaveBeenCalledWith({ id: 'p1', status: 'pending' }, expect.objectContaining({ status: 'expired' }));
  });
});

describe('Card price follows the admin buy rate', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test';
    process.env.PAYSTACK_ENABLED = 'true';
    process.env.CREDIT_PRICE = '1600';
  });
  afterEach(() => {
    process.env = { ...env };
  });

  const service = (ngnPerCreditBuy: number | null) =>
    new PaystackService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, undefined, { rates: async () => ({ ngnPerCreditBuy }) } as never);

  it('charges the rate set in admin settings, the same one bank transfers use', async () => {
    process.env.PAYSTACK_CURRENCY = 'NGN';
    expect(await service(1500).price()).toEqual({ currency: 'NGN', perCredit: 1500, minorPerCredit: 150_000n });
    expect(await service(1500).info()).toMatchObject({ card: true, currency: 'NGN', pricePerCredit: 1500 });
  });

  it('falls back to CREDIT_PRICE when no rate is set', async () => {
    process.env.PAYSTACK_CURRENCY = 'NGN';
    expect(await service(null).price()).toEqual({ currency: 'NGN', perCredit: 1600, minorPerCredit: 160_000n });
  });

  it('ignores the naira rate when Paystack charges in dollars', async () => {
    process.env.PAYSTACK_CURRENCY = 'USD';
    process.env.CREDIT_PRICE = '1';
    expect(await service(1500).price()).toEqual({ currency: 'USD', perCredit: 1, minorPerCredit: 100n });
  });
});

describe('Paystack chargebacks and refunds take the credits back', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test';
    process.env.PAYSTACK_ENABLED = 'true';
  });
  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  function setup(opts: { purchaseStatus?: string; deposit?: boolean } = {}) {
    const purchase = opts.deposit ? null : { id: 'p1', userId: 'u1', reference: 'ss_ref123', currency: 'NGN', amountMinor: 1_600_000n, credits: 10n * USDC, status: opts.purchaseStatus ?? 'paid' };
    const deposit = { userId: 'u2', provider: 'paystack', externalId: 'dva_ref1', credits: 5n * USDC };
    const purchases = { findOneBy: vi.fn(async ({ reference }: { reference: string }) => (purchase && reference === purchase.reference ? purchase : null)) };
    const entries = new Map<string, Record<string, unknown>>();
    const updates: unknown[][] = [];
    const m = {
      query: vi.fn(async () => undefined),
      update: vi.fn(async (...a: unknown[]) => (updates.push(a), { affected: 1 })),
      createQueryBuilder: () => {
        let row: Record<string, unknown> = {};
        const qb = {
          insert: () => qb,
          into: () => qb,
          values: (v: Record<string, unknown>) => ((row = v), qb),
          orIgnore: () => qb,
          execute: async () => {
            if (entries.has(row.ref as string)) return { identifiers: [] };
            entries.set(row.ref as string, row);
            return { identifiers: [{ id: row.ref }] };
          },
        };
        return qb;
      },
    };
    const data = {
      transaction: vi.fn(async (fn: (x: typeof m) => Promise<unknown>) => fn(m)),
      getRepository: () => ({ findOneBy: vi.fn(async ({ externalId }: { externalId: string }) => (opts.deposit && externalId === deposit.externalId ? deposit : null)) }),
    };
    const logs = { security: vi.fn() };
    const events = { emit: vi.fn(), emitAsync: vi.fn(async () => []) };
    const notifications = { notify: vi.fn(async () => undefined) };
    const s = new PaystackService({} as never, {} as never, logs as never, data as never, {} as never, purchases as never, events as never, undefined, undefined, undefined, notifications as never);
    return { s, entries, updates, events, notifications, logs };
  }

  it('finds the transaction reference in charges, refunds and disputes', () => {
    expect(eventReference({ reference: 'a' })).toBe('a');
    expect(eventReference({ transaction_reference: 'b' })).toBe('b');
    expect(eventReference({ transaction: { reference: 'c' } })).toBe('c');
    expect(eventReference({})).toBeNull();
    expect(eventReference(undefined)).toBeNull();
  });

  it('a chargeback removes the credits once, cancels withdrawals and pauses the account', async () => {
    const { s, entries, updates, events, notifications } = setup();
    await s.reverse('ss_ref123', 'disputed');
    await s.reverse('ss_ref123', 'disputed');
    expect([...entries.values()]).toEqual([expect.objectContaining({ userId: 'u1', kind: 'chargeback', bucket: 'bought', amount: -10n * USDC, ref: 'chargeback:paystack:ss_ref123' })]);
    expect(updates[0][2]).toMatchObject({ status: 'disputed' });
    expect(events.emitAsync).toHaveBeenCalledTimes(1);
    expect(events.emitAsync).toHaveBeenCalledWith('paystack.reversal', { userId: 'u1', reference: 'ss_ref123', kind: 'disputed' });
    expect(events.emit).toHaveBeenCalledWith('account.tampering', expect.objectContaining({ userId: 'u1', event: 'payment_reversed' }));
    expect(notifications.notify).toHaveBeenCalledTimes(1);
  });

  it('a refunded bank transfer into a member account number is taken back too', async () => {
    const { s, entries } = setup({ deposit: true });
    await s.reverse('dva_ref1', 'refunded');
    expect(entries.get('chargeback:deposit:paystack:dva_ref1')).toMatchObject({ userId: 'u2', amount: -5n * USDC });
  });

  it('ignores references it never credited', async () => {
    const unpaid = setup({ purchaseStatus: 'pending' });
    await unpaid.s.reverse('ss_ref123', 'disputed');
    await unpaid.s.reverse('ss_other', 'refunded');
    expect(unpaid.entries.size).toBe(0);
    expect(unpaid.events.emit).not.toHaveBeenCalled();
  });

  it('webhook: charge.dispute.create and refund.processed both reverse', async () => {
    const signed = (body: object) => {
      const raw = Buffer.from(JSON.stringify(body));
      return [raw, createHmac('sha512', 'sk_test').update(raw).digest('hex')] as const;
    };
    const { s } = setup();
    const reverse = vi.spyOn(s, 'reverse').mockResolvedValue(undefined);
    await s.webhook(...signed({ event: 'charge.dispute.create', data: { id: 9, transaction: { reference: 'ss_ref123' } } }));
    await s.webhook(...signed({ event: 'refund.processed', data: { transaction_reference: 'ss_ref123' } }));
    expect(reverse.mock.calls).toEqual([
      ['ss_ref123', 'disputed'],
      ['ss_ref123', 'refunded'],
    ]);
  });
});

describe('Card checkout is refused when the naira rate is behind the market', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test';
    process.env.PAYSTACK_ENABLED = 'true';
    process.env.PAYSTACK_CURRENCY = 'NGN';
    process.env.CREDIT_PRICE = '1500';
  });
  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  const service = (market: number | null, status = 'active') => {
    const users = { findOneBy: vi.fn(async () => ({ id: 'u1', email: 'a@b.co', emailVerifiedAt: new Date(), status })) };
    const purchases = { create: (x: unknown) => x, save: vi.fn(async (x: unknown) => x), update: vi.fn() };
    const fx = { market: vi.fn(async () => market), alert: vi.fn() };
    const s = new PaystackService({} as never, { get: () => '' } as never, {} as never, {} as never, users as never, purchases as never, undefined, { rates: async () => ({ ngnPerCreditBuy: null }) } as never, fx as never);
    return { s, purchases, fx };
  };

  it.each([
    ['the buy rate is over 3% under market', 1600],
    ['the feed has no fresh rate', null],
  ])('when %s', async (_, market) => {
    const { s, purchases, fx } = service(market);
    await expect(s.start('u1', 10)).rejects.toMatchObject({ status: 503 });
    expect(purchases.save).not.toHaveBeenCalled();
    expect(fx.alert).toHaveBeenCalled();
  });

  it('for an account under review', async () => {
    const { s, purchases } = service(1500, 'restricted');
    await expect(s.start('u1', 10)).rejects.toMatchObject({ response: { code: 'account_restricted' } });
    expect(purchases.save).not.toHaveBeenCalled();
  });

  it('but opens within 3% of market', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: true, data: { authorization_url: 'https://checkout', reference: 'x' } }));
    const { s } = service(1530);
    await expect(s.start('u1', 10)).resolves.toMatchObject({ authorizationUrl: 'https://checkout' });
  });
});
