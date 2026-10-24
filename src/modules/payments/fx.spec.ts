import { describe, expect, it } from 'vitest';
import { minimumIn, usdRate } from './fx.js';

const reply = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

describe('fx', () => {
  it('rounds the minimum up to a whole unit', () => {
    expect(minimumIn(3, 1532.4)).toBe(4598);
    expect(minimumIn(3, 1)).toBe(3);
  });

  it('reads a rate, and treats USD as 1', async () => {
    expect(await usdRate('usd', reply({}))).toBe(1);
    expect(await usdRate('NGN', reply({ result: 'success', rates: { NGN: 1600 } }))).toBe(1600);
    expect(await usdRate('XYZ', reply({}))).toBeNull();
  });
});
