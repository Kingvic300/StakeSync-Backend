import { Keypair, TransactionBuilder, Transaction, Account, Operation, Asset, rpc, StrKey } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PayoutsService } from './payouts.service.js';
import { STELLAR_USDC_ISSUER } from '../credits/stellar-deposits.js';

const PASS = 'Public Global Stellar Network ; September 2015';
const treasury = Keypair.random().publicKey();
const dest = Keypair.random().publicKey();
const usdc = (balance: string) => ({ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: STELLAR_USDC_ISSUER, balance });

function horizon(opts: { treasuryUsdc?: string; destTrusts?: boolean; destExists?: boolean } = {}) {
  return vi.fn(async (url: string) => {
    const addr = url.split('/accounts/')[1];
    if (addr === treasury) return new Response(JSON.stringify({ sequence: '100', balances: [{ asset_type: 'native', balance: '50' }, usdc(opts.treasuryUsdc ?? '500.0000000')] }), { status: 200 });
    if (addr === dest) {
      if (opts.destExists === false) return new Response('', { status: 404 });
      return new Response(JSON.stringify({ sequence: '1', balances: [opts.destTrusts === false ? { asset_type: 'native', balance: '1' } : usdc('0')] }), { status: 200 });
    }
    return new Response('', { status: 404 });
  });
}

function service() {
  const rows = new Map<string, any>();
  const repo = {
    create: (x: any) => ({ id: 'p1', createdAt: new Date(), ...x }),
    save: vi.fn(async (x: any) => {
      rows.set(x.id, { ...x });
      return x;
    }),
    findOneBy: vi.fn(async ({ id }: { id: string }) => rows.get(id) ?? null),
    update: vi.fn(async ({ id, status }: { id: string; status?: string }, patch: any) => {
      const r = rows.get(id);
      if (!r || (status && r.status !== status)) return { affected: 0 };
      Object.assign(r, patch);
      return { affected: 1 };
    }),
    find: vi.fn(async () => []),
  };
  const audit = { log: vi.fn() };
  const config = { get: (k: string) => (k === 'stellar.rpcUrl' ? 'https://rpc.example' : PASS) };
  const s = new PayoutsService(repo as never, audit as never, config as never);
  return { s, rows, audit };
}

const signedWith = (amount: string, seq = '101') => {
  const tx = new TransactionBuilder(new Account(treasury, String(Number(seq) - 1)), { fee: '10000', networkPassphrase: PASS })
    .addOperation(Operation.payment({ destination: dest, asset: new Asset('USDC', STELLAR_USDC_ISSUER), amount }))
    .setTimeout(900)
    .build();
  return tx.toXDR();
};

describe('owner payouts', () => {
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    env = { ...process.env };
    process.env.STELLAR_DEPOSIT_ACCOUNT = treasury;
    process.env.STELLAR_HORIZON_URL = 'https://horizon.example';
    delete process.env.PAYOUT_MAX_USDC;
  });
  afterEach(() => {
    process.env = env;
    vi.unstubAllGlobals();
  });

  it('pays a Klyro wallet (a contract) through the USDC token contract, simulated first', async () => {
    vi.stubGlobal('fetch', horizon());
    const klyro = StrKey.encodeContract(Buffer.alloc(32, 7));
    const prepare = vi.spyOn(rpc.Server.prototype, 'prepareTransaction').mockImplementation(async (tx: any) => tx);
    const { s } = service();
    const out = await s.prepare('admin1', { to: klyro, amount: '12.5', note: 'Klyro payout' });
    expect(prepare).toHaveBeenCalledOnce();
    prepare.mockRestore();
    const tx = TransactionBuilder.fromXDR(out.xdr, PASS) as Transaction;
    const op = tx.operations[0] as any;
    expect(op.type).toBe('invokeHostFunction');
    expect(out.to).toBe(klyro);
    expect(out.amount).toBe('12.5000000');
  });

  it('prepares an unsigned USDC payment from the treasury at the next sequence', async () => {
    vi.stubGlobal('fetch', horizon());
    const { s, audit } = service();
    const out = await s.prepare('admin1', { to: dest, amount: '12.5', note: 'Q4 owner payout' });
    const tx = TransactionBuilder.fromXDR(out.xdr, PASS) as Transaction;
    expect(tx.source).toBe(treasury);
    expect(tx.sequence).toBe('101');
    const op = tx.operations[0] as any;
    expect(op.type).toBe('payment');
    expect(op.destination).toBe(dest);
    expect(op.amount).toBe('12.5000000');
    expect(op.asset.getCode()).toBe('USDC');
    expect(out.status).toBe('prepared');
    expect(out.to).toBe(dest);
    expect(audit.log).toHaveBeenCalledWith('admin1', 'Prepared USDC payout', expect.any(String), 'Q4 owner payout', expect.anything());
  });

  it('refuses an invalid address, a non-positive or over-limit amount, and a short treasury', async () => {
    vi.stubGlobal('fetch', horizon({ treasuryUsdc: '10.0000000' }));
    const { s } = service();
    await expect(s.prepare('a', { to: 'not-an-address', amount: '5', note: '' })).rejects.toMatchObject({ response: { code: 'invalid_address' } });
    await expect(s.prepare('a', { to: dest, amount: '0', note: '' })).rejects.toMatchObject({ response: { code: 'invalid_amount' } });
    await expect(s.prepare('a', { to: dest, amount: '5000.01', note: '' })).rejects.toMatchObject({ response: { code: 'amount_over_limit' } });
    await expect(s.prepare('a', { to: dest, amount: '50', note: '' })).rejects.toMatchObject({ response: { code: 'insufficient_treasury' } });
  });

  it('refuses a wallet that is not funded or does not trust USDC', async () => {
    vi.stubGlobal('fetch', horizon({ destExists: false }));
    await expect(service().s.prepare('a', { to: dest, amount: '5', note: '' })).rejects.toMatchObject({ response: { code: 'no_account' } });
    vi.stubGlobal('fetch', horizon({ destTrusts: false }));
    await expect(service().s.prepare('a', { to: dest, amount: '5', note: '' })).rejects.toMatchObject({ response: { code: 'no_trustline' } });
  });

  it('refuses a signed transaction that is not the prepared one', async () => {
    vi.stubGlobal('fetch', horizon());
    const { s } = service();
    const out = await s.prepare('admin1', { to: dest, amount: '12.5', note: '' });
    await expect(s.submit('admin1', out.id, signedWith('99.0000000'))).rejects.toMatchObject({ response: { code: 'wrong_transaction' } });
    await expect(s.submit('admin1', out.id, 'garbage')).rejects.toMatchObject({ response: { code: 'invalid_xdr' } });
  });
});
