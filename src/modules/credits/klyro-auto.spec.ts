import { StrKey } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { klyroAutoCheck } from './klyro-auto.js';

const klyro = StrKey.encodeContract(Buffer.alloc(32, 9));
const plain = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
const H = 3600_000;

describe('automatic Klyro payouts', () => {
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    env = { ...process.env };
    delete process.env.KLYRO_AUTO_PAYOUT_ENABLED;
    delete process.env.KLYRO_AUTO_PAYOUT_MAX_USDC;
    delete process.env.KLYRO_AUTO_PAYOUT_WINDOW_HOURS;
  });
  afterEach(() => {
    process.env = env;
  });

  it('is on by default', () => {
    expect(klyroAutoCheck({ address: klyro, amountUsd: 10, lastAutoAt: null })).toEqual({ ok: true });
  });

  it('can be switched off', () => {
    process.env.KLYRO_AUTO_PAYOUT_ENABLED = 'false';
    expect(klyroAutoCheck({ address: klyro, amountUsd: 10, lastAutoAt: null })).toEqual({ ok: false, reason: 'disabled' });
  });

  it('only sends to Klyro wallets, never plain Stellar accounts', () => {
    expect(klyroAutoCheck({ address: plain, amountUsd: 10, lastAutoAt: null })).toEqual({ ok: false, reason: 'not_contract' });
  });

  it('allows up to 500 USDC at once, not more', () => {
    expect(klyroAutoCheck({ address: klyro, amountUsd: 500, lastAutoAt: null })).toEqual({ ok: true });
    expect(klyroAutoCheck({ address: klyro, amountUsd: 500.01, lastAutoAt: null })).toEqual({ ok: false, reason: 'over_cap' });
  });

  it('has no wait between payouts by default', () => {
    const now = new Date('2026-11-24T12:00:00Z');
    expect(klyroAutoCheck({ address: klyro, amountUsd: 100, lastAutoAt: new Date(now.getTime() - 60_000), now })).toEqual({ ok: true });
  });

  it('honours a wait when one is set', () => {
    process.env.KLYRO_AUTO_PAYOUT_WINDOW_HOURS = '48';
    const now = new Date('2026-11-24T12:00:00Z');
    expect(klyroAutoCheck({ address: klyro, amountUsd: 100, lastAutoAt: new Date(now.getTime() - 47 * H), now })).toEqual({ ok: false, reason: 'window_open' });
    expect(klyroAutoCheck({ address: klyro, amountUsd: 100, lastAutoAt: new Date(now.getTime() - 48 * H), now })).toEqual({ ok: true });
  });
});
