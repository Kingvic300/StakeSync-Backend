import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { matchLinqOrder, nigerianPhone } from './deposits.service.js';
import { linqCustomerRef, linqOutcome, parseLinqEvent, validLinqSignature } from './linq.service.js';

const SECRET = 'whsec_0123456789abcdef';
const sign = (raw: string, secret = SECRET) => 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');

describe('Linq webhook', () => {
  const raw = JSON.stringify({ event: 'order.completed', orderId: 'o-1', txHash: 'a'.repeat(64) });

  it('accepts only a signature over the exact bytes, under our secret', () => {
    expect(validLinqSignature(Buffer.from(raw), sign(raw), SECRET)).toBe(true);
    expect(validLinqSignature(Buffer.from(raw + ' '), sign(raw), SECRET)).toBe(false);
    expect(validLinqSignature(Buffer.from(raw), sign(raw, 'another_secret_value'), SECRET)).toBe(false);
    expect(validLinqSignature(Buffer.from(raw), 'sha256=short', SECRET)).toBe(false);
    expect(validLinqSignature(Buffer.from(raw), undefined, SECRET)).toBe(false);
    // No secret configured: nothing verifies.
    expect(validLinqSignature(Buffer.from(raw), sign(raw, ''), '')).toBe(false);
  });

  it('parses only the three order events', () => {
    expect(parseLinqEvent(Buffer.from(raw))?.orderId).toBe('o-1');
    expect(parseLinqEvent(Buffer.from(JSON.stringify({ event: 'order.refunded', orderId: 'o-1' })))).toBeNull();
    expect(parseLinqEvent(Buffer.from('not json'))).toBeNull();
  });
});

describe('Linq order status', () => {
  it('reads paid, failed and pending from an open vocabulary', () => {
    expect(linqOutcome('settled')).toBe('paid');
    expect(linqOutcome('COMPLETED')).toBe('paid');
    expect(linqOutcome('refunded')).toBe('failed');
    expect(linqOutcome('expired')).toBe('failed');
    expect(linqOutcome('awaiting_deposit')).toBe('pending');
    expect(linqOutcome(undefined)).toBe('pending');
  });

  it('gives each member one stable reference', () => {
    expect(linqCustomerRef('4f1c2a9e-0b7d-4e55-9a51-1d2f3c4b5a69')).toBe('ss-4f1c2a9e0b7d4e559a511d2f3c4b5a69');
  });
});

describe('Nigerian phone numbers', () => {
  it('normalises to 11 local digits', () => {
    expect(nigerianPhone('08031234567')).toBe('08031234567');
    expect(nigerianPhone('+234 803 123 4567')).toBe('08031234567');
    expect(nigerianPhone('2348031234567')).toBe('08031234567');
    expect(nigerianPhone('0803123456')).toBeNull();
    expect(nigerianPhone('05031234567')).toBeNull();
  });
});

describe('Matching a memo-less USDC arrival to a Linq order', () => {
  const t = (min: number) => new Date(Date.UTC(2026, 10, 9, 12, min));
  const order = (id: string, usdc: bigint, created: Date, txHash: string | null = null) => ({ id, amountUsdc: usdc, createdAt: created, txHash });

  it('matches the one open order for that amount placed before it landed', () => {
    const open = [order('a', 10_000_000n, t(0)), order('b', 25_000_000n, t(1))];
    expect(matchLinqOrder({ amount: 10_000_000n, at: t(5) }, open)?.id).toBe('a');
    // Within 1% still fits; 2% off doesn't.
    expect(matchLinqOrder({ amount: 9_950_000n, at: t(5) }, open)?.id).toBe('a');
    expect(matchLinqOrder({ amount: 9_800_000n, at: t(5) }, open)).toBeNull();
  });

  it('refuses when ambiguous, when the order came later, or when it is already paid', () => {
    expect(matchLinqOrder({ amount: 10_000_000n, at: t(5) }, [order('a', 10_000_000n, t(0)), order('b', 10_000_000n, t(2))])).toBeNull();
    expect(matchLinqOrder({ amount: 10_000_000n, at: t(5) }, [order('a', 10_000_000n, t(9))])).toBeNull();
    expect(matchLinqOrder({ amount: 10_000_000n, at: t(5) }, [order('a', 10_000_000n, t(0), 'f'.repeat(64))])).toBeNull();
  });
});
