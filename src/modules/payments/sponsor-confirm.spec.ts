import { Keypair } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';
import { PaymentsService } from './payments.service.js';

/**
 * Audit C1: one real sponsorship transaction used to confirm any number of sponsorship rows, and
 * each row's fee was later refunded from the platform wallet. A signature now confirms one row,
 * and only if it moved the money into this challenge's vault.
 */
describe('Confirming a sponsorship', () => {
  const sponsorWallet = Keypair.generate().publicKey.toBase58();
  const pda = Keypair.generate().publicKey.toBase58();

  function setup(opts: { transferOk?: boolean; signatureTaken?: boolean } = {}) {
    const rows = new Map([
      ['s1', { id: 's1', challengeId: 'c1', sponsorUserId: 'u1', wallet: sponsorWallet, amount: 50_000_000n, fee: 2_500_000n, feeStatus: 'none', status: 'pending', signature: null as string | null }],
      ['s2', { id: 's2', challengeId: 'c1', sponsorUserId: 'u1', wallet: sponsorWallet, amount: 50_000_000n, fee: 2_500_000n, feeStatus: 'none', status: 'pending', signature: null as string | null }],
    ]);
    const sponsors = {
      findOneBy: vi.fn(async ({ id, sponsorUserId }: { id: string; sponsorUserId: string }) => {
        const r = rows.get(id);
        return r && r.sponsorUserId === sponsorUserId ? { ...r } : null;
      }),
      exists: vi.fn(async ({ where }: { where: { signature?: string; feeSignature?: string }[] }) => {
        const sig = where[0].signature;
        return Boolean(opts.signatureTaken) || [...rows.values()].some((r) => r.signature === sig);
      }),
      update: vi.fn(async ({ id }: { id: string }, patch: { status: string; signature: string }) => {
        const r = rows.get(id)!;
        Object.assign(r, patch);
        return { affected: 1 };
      }),
    };
    const challenges = { findOneByOrFail: vi.fn(async () => ({ id: 'c1', challengePda: pda })), update: vi.fn() };
    const insert = { insert: () => insert, values: () => insert, orIgnore: () => insert, execute: vi.fn() };
    const ledger = { createQueryBuilder: () => insert };
    const solana = {
      confirmExternal: vi.fn(async () => true),
      verifyUsdcTransfer: vi.fn(async () => opts.transferOk ?? true),
      fetchChallenge: vi.fn(async () => null),
    };
    const worker = { recordSponsorFee: vi.fn() };
    const events = { emit: vi.fn() };
    const svc = new PaymentsService(
      {} as never, challenges as never, {} as never, {} as never, ledger as never, sponsors as never, {} as never,
      solana as never, {} as never, worker as never, {} as never, {} as never, {} as never, {} as never, events as never,
    );
    return { svc, rows, solana, worker };
  }

  it('confirms with a transaction that paid this challenge’s vault', async () => {
    const { svc, rows, solana, worker } = setup();
    expect(await svc.confirmSponsor('s1', 'SIG1', 'u1')).toEqual({ status: 'sponsored' });
    expect(rows.get('s1')!.status).toBe('confirmed');
    expect((solana.verifyUsdcTransfer.mock.calls[0] as unknown[])[2]).toMatchObject({ toBase58: expect.any(Function) });
    expect(String((solana.verifyUsdcTransfer.mock.calls[0] as unknown as [unknown, unknown, { toBase58(): string }])[2].toBase58())).toBe(pda);
    expect(worker.recordSponsorFee).toHaveBeenCalledTimes(1);
  });

  it('refuses to reuse that transaction for a second sponsorship', async () => {
    const { svc, rows, worker } = setup();
    await svc.confirmSponsor('s1', 'SIG1', 'u1');
    await expect(svc.confirmSponsor('s2', 'SIG1', 'u1')).rejects.toMatchObject({ response: { code: 'signature_used' } });
    expect(rows.get('s2')!.status).toBe('pending');
    expect(worker.recordSponsorFee).toHaveBeenCalledTimes(1);
  });

  it('refuses an unrelated transaction that never reached the vault', async () => {
    const { svc, rows, worker } = setup({ transferOk: false });
    await expect(svc.confirmSponsor('s1', 'OTHER', 'u1')).rejects.toMatchObject({ response: { code: 'transfer_mismatch' } });
    expect(rows.get('s1')!.status).toBe('pending');
    expect(worker.recordSponsorFee).not.toHaveBeenCalled();
  });

  it('won’t confirm someone else’s sponsorship', async () => {
    const { svc } = setup();
    await expect(svc.confirmSponsor('s1', 'SIG1', 'u2')).rejects.toMatchObject({ response: { code: 'not_found' } });
  });
});
