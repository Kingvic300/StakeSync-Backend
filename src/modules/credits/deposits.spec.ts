import { PublicKey, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { depositKeypair, usdcReceived } from './deposits.service.js';
import { nairaToKobo, pick } from './rubies.service.js';
import { isSolanaAddress, payoutFor } from './withdrawals.service.js';

const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SEED = 'ab'.repeat(32);

const tx = (pre: [number, string, string][], post: [number, string, string][], err: unknown = null) =>
  ({
    meta: {
      err,
      preTokenBalances: pre.map(([accountIndex, owner, amount]) => ({ accountIndex, owner, mint: MINT, uiTokenAmount: { amount } })),
      postTokenBalances: post.map(([accountIndex, owner, amount]) => ({ accountIndex, owner, mint: MINT, uiTokenAmount: { amount } })),
    },
  }) as unknown as ParsedTransactionWithMeta;

describe('USDC deposits', () => {
  it('derives the same address for the same number, and different ones otherwise', () => {
    expect(depositKeypair(SEED, 1).publicKey.toBase58()).toBe(depositKeypair(SEED, 1).publicKey.toBase58());
    expect(depositKeypair(SEED, 1).publicKey.toBase58()).not.toBe(depositKeypair(SEED, 2).publicKey.toBase58());
    expect(depositKeypair('cd'.repeat(32), 1).publicKey.toBase58()).not.toBe(depositKeypair(SEED, 1).publicKey.toBase58());
  });

  it('counts only what our addresses received, from the chain’s own balances', () => {
    const ours = new Set(['me']);
    // Someone sends 5 USDC to an account that already had 2: we credit 5, not 7.
    expect(usdcReceived(tx([[1, 'me', '2000000'], [0, 'them', '9000000']], [[1, 'me', '7000000'], [0, 'them', '4000000']]), MINT, ours).get('me')).toBe(5_000_000n);
    // A brand-new token account has no "before" entry.
    expect(usdcReceived(tx([], [[3, 'me', '1500000']]), MINT, ours).get('me')).toBe(1_500_000n);
    // Our own sweep out is never a deposit, nor is a failed transaction or someone else's account.
    expect(usdcReceived(tx([[1, 'me', '7000000']], [[1, 'me', '0']]), MINT, ours).size).toBe(0);
    expect(usdcReceived(tx([], [[1, 'me', '5000000']], { InstructionError: [0, 'Custom'] }), MINT, ours).size).toBe(0);
    expect(usdcReceived(tx([], [[1, 'stranger', '5000000']]), MINT, ours).size).toBe(0);
  });
});

describe('Rubies parsing', () => {
  it('reads naira amounts to kobo, refusing anything odd', () => {
    expect(nairaToKobo('100.00')).toBe(10_000n);
    expect(nairaToKobo('1,500.5')).toBe(150_050n);
    expect(nairaToKobo(2500)).toBe(250_000n);
    for (const bad of ['0', '-5', '1.234', 'abc', '', undefined, null]) expect(nairaToKobo(bad as string)).toBeNull();
  });

  it('finds a field at the top level or one level down', () => {
    expect(pick({ responsecode: '00', virtualaccount: '1234567890' }, ['virtualaccount'])).toBe('1234567890');
    expect(pick({ data: { accountname: 'ADA OBI' } }, ['accountname'])).toBe('ADA OBI');
    expect(pick({ data: { accountname: '' } }, ['accountname'])).toBeNull();
  });
});

describe('Withdrawal amounts', () => {
  it('pays USDC 1:1 and naira at the locked rate, rounding down', () => {
    expect(payoutFor(10_000_000n, 'USDC', null)).toEqual({ rate: '1', payoutMinor: 10_000_000n });
    expect(payoutFor(10_000_000n, 'NGN', 1500)).toEqual({ rate: '1500.00', payoutMinor: 1_500_000n });
    // $0.333333 at ₦1,500.50 = ₦500.1666…, sent as 50,016 kobo.
    expect(payoutFor(333_333n, 'NGN', 1500.5)?.payoutMinor).toBe(50_016n);
    expect(payoutFor(10_000_000n, 'NGN', null)).toBeNull();
  });

  it('accepts wallet addresses only', () => {
    expect(isSolanaAddress(depositKeypair(SEED, 7).publicKey.toBase58())).toBe(true);
    expect(isSolanaAddress('not-an-address')).toBe(false);
    // A program-derived address (off the curve) can't be a wallet.
    const [pda] = PublicKey.findProgramAddressSync([Buffer.from('vault')], new PublicKey('ANKCFRDYu45J199F1teNEeCiRUC7xYRArMtiHRYkvAcV'));
    expect(isSolanaAddress(pda.toBase58())).toBe(false);
  });
});
