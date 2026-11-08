import { Account, Address, Contract, Keypair, nativeToScVal, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { StellarEscrow } from './stellar-escrow.js';

/**
 * The platform pays the fee for transactions people's wallets sign. These checks run before anything
 * is sent, so a stranger can't spend the platform's XLM, and nobody can get admin or verifier calls,
 * or someone else's transfers, paid for.
 */
describe('Paying for wallet transactions on Stellar', () => {
  const escrow = Keypair.random();
  const contractId = Address.contract(escrow.rawPublicKey()).toString();
  const usdc = Address.contract(Keypair.random().rawPublicKey()).toString();
  const platform = Keypair.random();
  const values: Record<string, unknown> = {
    'stellar.network': 'mainnet',
    'stellar.passphrase': Networks.PUBLIC,
    'stellar.rpcUrl': 'https://rpc.invalid',
    'stellar.contractId': contractId,
    'stellar.usdcSac': usdc,
    'stellar.platformSecret': platform.secret(),
    'stellar.maxFeeStroops': 5_000_000,
  };
  const chain = new StellarEscrow({ get: (k: string) => values[k] } as never);
  const user = Keypair.random();
  const other = Keypair.random();

  function tx(opts: { contract?: string; fn: string; args?: ReturnType<typeof nativeToScVal>[]; fee?: string; signer?: Keypair; source?: Keypair }) {
    const source = opts.source ?? user;
    const t = new TransactionBuilder(new Account(source.publicKey(), '1'), { fee: opts.fee ?? '1000', networkPassphrase: Networks.PUBLIC })
      .addOperation(new Contract(opts.contract ?? contractId).call(opts.fn, ...(opts.args ?? [])))
      .setTimeout(300)
      .build();
    t.sign(opts.signer ?? source);
    return t.toXDR();
  }
  const addr = (k: Keypair) => new Address(k.publicKey()).toScVal();

  it('refuses a transaction from a wallet the person hasn’t linked', async () => {
    await expect(chain.submitSigned(tx({ fn: 'join' }), [other.publicKey()])).rejects.toThrow(/linked wallets/);
  });

  it('refuses admin and verifier functions, even on the escrow', async () => {
    for (const fn of ['upgrade', 'update_config', 'record_period', 'resolve_dispute', 'cancel_challenge', 'create_challenge']) {
      await expect(chain.submitSigned(tx({ fn }), [user.publicKey()])).rejects.toThrow(/Stake-Sync transaction/);
    }
  });

  it('refuses other contracts, and USDC transfers out of someone else’s wallet', async () => {
    const random = Address.contract(Keypair.random().rawPublicKey()).toString();
    await expect(chain.submitSigned(tx({ contract: random, fn: 'join' }), [user.publicKey()])).rejects.toThrow(/Stake-Sync transaction/);
    await expect(chain.submitSigned(tx({ contract: usdc, fn: 'transfer', args: [addr(other), addr(user), nativeToScVal(1n, { type: 'i128' })] }), [user.publicKey()])).rejects.toThrow(/Stake-Sync transaction/);
    await expect(chain.submitSigned(tx({ contract: usdc, fn: 'approve', args: [addr(user), addr(other)] }), [user.publicKey()])).rejects.toThrow(/Stake-Sync transaction/);
  });

  it('refuses a fee above the cap', async () => {
    await expect(chain.submitSigned(tx({ fn: 'join', fee: '6000000' }), [user.publicKey()])).rejects.toThrow(/fee is too high/);
  });

  it('refuses garbage and fee bumps', async () => {
    await expect(chain.submitSigned('not xdr', [user.publicKey()])).rejects.toThrow(/couldn’t be read/);
    const inner = TransactionBuilder.fromXDR(tx({ fn: 'join' }), Networks.PUBLIC);
    const bump = TransactionBuilder.buildFeeBumpTransaction(user, '2000', inner as never, Networks.PUBLIC);
    bump.sign(user);
    await expect(chain.submitSigned(bump.toXDR(), [user.publicKey()])).rejects.toThrow(/couldn’t be read/);
  });

  it('only reads our own contract’s error codes', () => {
    const ours = `[Diagnostic Event] contract:${contractId}, topics:[error, Error(Contract, #15)]`;
    const token = `[Diagnostic Event] contract:${usdc}, topics:[error, Error(Contract, #14)]`;
    expect(chain.errorCode(new Error(token))).toBeUndefined();
    expect(chain.errorCode(new Error(`${token}\n${ours}`))).toBe(15);
  });
});
