import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { USDC } from '../../common/money.js';
import { creditsFor, PaystackService, validSignature } from './paystack.service.js';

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
    const m = { update: vi.fn(async (_e: unknown, where: { status: string }) => ({ affected: purchase.status === where.status ? ((purchase.status = 'paid'), 1) : 0 })) };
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
