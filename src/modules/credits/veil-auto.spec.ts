import { StrKey } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { veilAutoCheck } from './veil-auto.js';

const veil = StrKey.encodeContract(Buffer.alloc(32, 9));
const plain = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
const H = 3600_000;

describe('automatic Veil payouts', () => {
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    env = { ...process.env };
    process.env.VEIL_AUTO_PAYOUT_ENABLED = 'true';
    delete process.env.VEIL_AUTO_PAYOUT_MAX_USDC;
    delete process.env.VEIL_AUTO_PAYOUT_WINDOW_HOURS;
  });
  afterEach(() => {
    process.env = env;
  });

  it('is off unless enabled', () => {
    process.env.VEIL_AUTO_PAYOUT_ENABLED = 'false';
    expect(veilAutoCheck({ address: veil, amountUsd: 10, lastAutoAt: null })).toEqual({ ok: false, reason: 'disabled' });
  });

  it('only sends to Veil wallets, never plain Stellar accounts', () => {
    expect(veilAutoCheck({ address: plain, amountUsd: 10, lastAutoAt: null })).toEqual({ ok: false, reason: 'not_veil' });
  });

  it('allows up to 500 USDC at once, not more', () => {
    expect(veilAutoCheck({ address: veil, amountUsd: 500, lastAutoAt: null })).toEqual({ ok: true });
    expect(veilAutoCheck({ address: veil, amountUsd: 500.01, lastAutoAt: null })).toEqual({ ok: false, reason: 'over_cap' });
  });

  it('allows one automatic payout every 48 hours', () => {
    const now = new Date('2026-11-24T12:00:00Z');
    expect(veilAutoCheck({ address: veil, amountUsd: 100, lastAutoAt: new Date(now.getTime() - 47 * H), now })).toEqual({ ok: false, reason: 'window_open' });
    expect(veilAutoCheck({ address: veil, amountUsd: 100, lastAutoAt: new Date(now.getTime() - 48 * H), now })).toEqual({ ok: true });
  });
});
