import { describe, expect, it } from 'vitest';
import { cleanMemo, isStellarAddress } from './withdrawals.service.js';

describe('Stellar USDC payout details', () => {
  it('takes plain G… accounts only', () => {
    expect(isStellarAddress('GCBTZNFG23ZGMFRFQFAS3ZZD4C4767GFBHZG7XBAR3OE5PZOECED2YGX')).toBe(true);
    expect(isStellarAddress('GCBTZNFG23ZGMFRFQFAS3ZZD4C4767GFBHZG7XBAR3OE5PZOECED2YGY')).toBe(false); // bad checksum
    expect(isStellarAddress('CDQL7OSOOU3AEWAZS2B5GFBNY5B3FUIXB3UXV2VR6V75QJ76TJHQVPTO')).toBe(false); // contract
    expect(isStellarAddress('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')).toBe(false); // Solana
  });

  it('accepts an exchange memo as a number or short text, and nothing else', () => {
    expect(cleanMemo(undefined)).toBeNull();
    expect(cleanMemo('  ')).toBeNull();
    expect(cleanMemo(' 1234567 ')).toBe('1234567');
    expect(cleanMemo('binance-ref')).toBe('binance-ref');
    expect(cleanMemo('x'.repeat(29))).toBeUndefined();
    expect(cleanMemo('emoji🙂')).toBeUndefined();
  });
});
