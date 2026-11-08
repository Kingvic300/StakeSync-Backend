import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { StellarEscrow } from './stellar-escrow.js';

/**
 * Runs against Stellar testnet, so it's off unless STELLAR_LIVE=1. Needs a testnet deployment of the
 * contract whose verifier is STELLAR_VERIFIER_SECRET, plus funded STELLAR_PLATFORM_SECRET and
 * STELLAR_USER_SECRET accounts. Stake token is whatever the deployment uses (native XLM is fine).
 *
 *   STELLAR_LIVE=1 STELLAR_CONTRACT_ID=C... STELLAR_TOKEN=C... STELLAR_PLATFORM_SECRET=S... \
 *   STELLAR_VERIFIER_SECRET=S... STELLAR_USER_SECRET=S... npx vitest run stellar-escrow.live
 */
const live = process.env.STELLAR_LIVE === '1';
const env = process.env;

describe.skipIf(!live)('Stellar escrow on testnet', () => {
  const values: Record<string, unknown> = {
    'stellar.network': 'testnet',
    'stellar.passphrase': 'Test SDF Network ; September 2015',
    'stellar.rpcUrl': 'https://soroban-testnet.stellar.org',
    'stellar.contractId': env.STELLAR_CONTRACT_ID,
    'stellar.usdcSac': env.STELLAR_TOKEN,
    'stellar.platformSecret': env.STELLAR_PLATFORM_SECRET,
    'stellar.verifierSecret': env.STELLAR_VERIFIER_SECRET,
    'stellar.inclusionFee': 1000,
  };
  const chain = new StellarEscrow({ get: (k: string) => values[k] } as never);
  const user = live ? Keypair.fromSecret(env.STELLAR_USER_SECRET!) : Keypair.random();
  const hash = Buffer.alloc(32, 9);

  async function sign(tx: { transaction: string; networkPassphrase?: string }) {
    const t = TransactionBuilder.fromXDR(tx.transaction, tx.networkPassphrase!);
    t.sign(user);
    return (await chain.submitSigned(t.toXDR(), [user.publicKey()])).signature;
  }

  function args(startIn: number) {
    const now = Math.floor(Date.now() / 1000);
    return {
      rulesHash: hash,
      stakeMin: 1_000_000n,
      stakeMax: 5_000_000n,
      startTs: now + startIn,
      periodSecs: 60,
      periodCount: 1,
      requiredPeriods: 1,
      joinDeadline: now + startIn - 15,
      disputeWindowSecs: 3600,
      freeStrikes: 0,
      penaltyBps: [1000, 1000, 1000] as [number, number, number],
      freezePeriods: 0,
      maxParticipants: 0,
      forfeitsToFinishers: true,
    };
  }

  it('creates, joins with a fee-bumped wallet transaction, records a result, cancels and refunds', { timeout: 300_000 }, async () => {
    let prepared = '';
    const made = await chain.createChallenge(0n, args(90), null, async (s) => void (prepared = s));
    expect(prepared).toMatch(/^[0-9a-f]{64}@\d+$/);
    if ('pendingSig' in made) throw new Error('pending');
    // Retrying with the same transaction returns the same escrow instead of creating another.
    const again = await chain.createChallenge(0n, args(90), prepared, async () => undefined);
    expect(again).toEqual(made);

    const before = await chain.usdcBalance(user.publicKey());
    const joined = await sign(await chain.joinTx(made.ref, user.publicKey(), 2_000_000n, hash));
    expect(await chain.confirmExternal(joined)).toBe(true);
    const p = await chain.fetchParticipant(made.ref, user.publicKey());
    expect(p?.stake).toBe(2_000_000n);
    // The user paid the stake and joining fee, not the network fee.
    expect(before - (await chain.usdcBalance(user.publicKey()))).toBe(2_000_000n + p!.joinFee);

    // Someone else's wallet can't use the platform to pay for this person's transaction.
    const other = Keypair.random().publicKey();
    await expect(chain.submitSigned((await chain.transferTx(user.publicKey(), chain.platformAddress!, 1n)).transaction, [other])).rejects.toThrow(/linked wallets/);

    await chain.send([await chain.cancelOp(made.ref)]);
    expect((await chain.fetchChallenge(made.ref))?.status).toBe('cancelled');
    const refund = await sign(await chain.withdrawTx('refund', made.ref, user.publicKey()));
    expect(await chain.confirmExternal(refund)).toBe(true);
    expect((await chain.fetchParticipant(made.ref, user.publicKey()))?.claimed).toBe(true);
    expect(await chain.escrowBalance(made.ref)).toBe(0n);
    expect(await chain.usdcBalance(user.publicKey())).toBe(before);

    // Verifier path: its own signature, the platform's fee bump. The period must have ended.
    const second = await chain.createChallenge(0n, args(60), null, async () => undefined);
    if ('pendingSig' in second) throw new Error('pending');
    await sign(await chain.joinTx(second.ref, user.publicKey(), 1_000_000n, hash));
    await expect(chain.send([await chain.recordPeriodOp(second.ref, user.publicKey(), 0, 'verified')], { verifier: true })).rejects.toSatisfy(
      (e: unknown) => chain.errorCode(e) === chain.errors.PeriodNotOver,
    );
    const wait = (Number(args(60).startTs) + 60 - Math.floor(Date.now() / 1000) + 10) * 1000;
    await new Promise((r) => setTimeout(r, Math.max(wait, 0)));
    await chain.send([await chain.recordPeriodOp(second.ref, user.publicKey(), 0, 'verified')], { verifier: true });
    await expect(chain.send([await chain.recordPeriodOp(second.ref, user.publicKey(), 0, 'missed')], { verifier: true })).rejects.toSatisfy(
      (e: unknown) => chain.errorCode(e) === chain.errors.AlreadyRecorded,
    );
  });
});
