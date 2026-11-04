import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { creditsFor, validSignature } from './paystack.service.js';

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
