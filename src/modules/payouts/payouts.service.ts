import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Account, Asset, Contract, Horizon, Keypair, nativeToScVal, Operation, rpc, StrKey, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { Repository } from 'typeorm';
import { AppError, conflict, errMsg, notFound, unavailable } from '../../common/errors.js';
import { AuditService } from '../../core/audit.service.js';
import { horizonUrl, STELLAR_USDC_ISSUER, stellarAmountToUnits, stellarDepositAccount } from '../credits/stellar-deposits.js';
import { type PayoutStatus, StellarPayout } from './payout.entities.js';

/** A contract send that failed. `sent` true means the network may have taken it: never resend blindly. */
export class SubmitError extends Error {
  constructor(
    message: string,
    readonly sent: boolean,
    readonly hash?: string,
  ) {
    super(message);
  }
}

/** A transaction that calls a contract (a Klyro payout), rather than a plain payment. */
const isContractCall = (tx: Transaction) => tx.operations.some((op) => op.type === 'invokeHostFunction');

/** A prepared payout is good for this long; past it, signers have to start again. */
export const PAYOUT_TTL_SECS = 15 * 60;
/** Fee bid per payout, in stroops. The network charges only what's needed; this is the ceiling. */
const FEE_STROOPS = '10000';
/** Most one payout can send, in USDC. Set PAYOUT_MAX_USDC to change it. */
export const payoutMaxUsdc = () => Number(process.env.PAYOUT_MAX_USDC || 5000);

interface HorizonAccount {
  sequence: string;
  balances: { asset_type: string; asset_code?: string; asset_issuer?: string; balance: string }[];
}

/** The treasury account and its USDC balance, or null if the account isn't on Stellar. */
async function loadAccount(address: string): Promise<HorizonAccount | null> {
  const res = await fetch(`${horizonUrl()}/accounts/${address}`).catch(() => null);
  if (!res) throw unavailable('Stellar didn’t answer. Try again in a minute.');
  if (res.status === 404) return null;
  if (!res.ok) throw unavailable('Stellar didn’t answer. Try again in a minute.');
  return (await res.json()) as HorizonAccount;
}

const usdcBalanceUnits = (acc: HorizonAccount) => {
  const b = acc.balances.find((x) => x.asset_code === 'USDC' && x.asset_issuer === STELLAR_USDC_ISSUER);
  return b ? (stellarAmountToUnits(b.balance) ?? 0n) : 0n;
};

@Injectable()
export class PayoutsService {
  private readonly log = new Logger('Payouts');
  private readonly passphrase: string;
  private readonly rpcUrl: string;

  constructor(
    @InjectRepository(StellarPayout) private readonly payouts: Repository<StellarPayout>,
    private readonly audit: AuditService,
    config: ConfigService,
  ) {
    this.passphrase = config.get<string>('stellar.passphrase')!;
    this.rpcUrl = config.get<string>('stellar.rpcUrl')!;
  }

  /**
   * A USDC transfer from the treasury to a contract (a Klyro wallet), through the USDC token contract.
   * Soroban needs a simulation first for its fee and footprint; the signers then sign the result.
   */
  private async contractTransfer(from: string, sequence: string, to: string, units: bigint): Promise<Transaction> {
    const token = new Contract(new Asset('USDC', STELLAR_USDC_ISSUER).contractId(this.passphrase));
    // The token contract counts 7 decimal places; our units have 6.
    const op = token.call('transfer', nativeToScVal(from, { type: 'address' }), nativeToScVal(to, { type: 'address' }), nativeToScVal(units * 10n, { type: 'i128' }));
    const draft = new TransactionBuilder(new Account(from, sequence), { fee: FEE_STROOPS, networkPassphrase: this.passphrase })
      .addOperation(op)
      .setTimeout(PAYOUT_TTL_SECS)
      .build();
    try {
      return (await this.rpc().prepareTransaction(draft)) as Transaction;
    } catch (e) {
      this.log.warn(`contract payout simulation failed: ${errMsg(e)}`);
      throw new AppError('contract_transfer_failed', 'Stellar couldn’t prepare the payment to that Klyro wallet. Try again in a minute.');
    }
  }

  /**
   * Sends a contract call through Soroban RPC and waits for its result. `sent: false` means the network
   * did not take it, so nothing moved; `sent: true` with no hash means we don't know yet, so check Stellar
   * before anyone resends it.
   */
  private async submitContract(tx: Transaction): Promise<{ hash: string }> {
    const server = this.rpc();
    const sent = await server.sendTransaction(tx);
    if (sent.status === 'ERROR') throw new SubmitError(`Soroban RPC rejected the transaction: ${sent.errorResult?.toXDR('base64') ?? 'unknown error'}`, false);
    const done = await server.pollTransaction(sent.hash);
    if (done.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash: sent.hash };
    throw new SubmitError(`transaction ${sent.hash} ended as ${done.status}`, done.status !== rpc.Api.GetTransactionStatus.NOT_FOUND, sent.hash);
  }

  /**
   * An automatic Klyro withdrawal: a USDC payment from the payout wallet, the Stellar account of
   * STELLAR_AUTO_SIGNER_SECRET. It's a hot wallet the server signs for alone, kept topped up from the
   * treasury, so the treasury's multisig never changes. The caller has already checked the limits.
   * Returns the Stellar hash.
   */
  async sendKlyroAuto(to: string, units: bigint, note: string): Promise<string> {
    const secret = process.env.STELLAR_AUTO_SIGNER_SECRET;
    if (!secret) throw unavailable('Automatic Klyro payouts are not set up yet.');
    const signer = Keypair.fromSecret(secret);
    const from = signer.publicKey();
    const wallet = await loadAccount(from);
    if (!wallet) throw unavailable(`The payout wallet ${from} isn’t on Stellar yet. Send it XLM and add a USDC trustline.`);
    if (usdcBalanceUnits(wallet) < units) throw conflict('insufficient_payout_wallet', `The payout wallet ${from} doesn’t hold enough USDC. Top it up from the treasury.`);
    const tx = await this.contractTransfer(from, wallet.sequence, to, units);
    tx.sign(signer);
    try {
      const res = await this.submitContract(tx);
      this.log.log(`automatic Klyro payout sent (${note}): ${res.hash}`);
      return res.hash;
    } catch (e) {
      if (e instanceof SubmitError && e.sent) this.log.warn(`automatic Klyro payout ${e.hash ?? '?'} needs checking on Stellar: ${e.message}`);
      throw e;
    }
  }

  private rpc() {
    return new rpc.Server(this.rpcUrl, { allowHttp: false });
  }

  list() {
    return this.payouts.find({ order: { createdAt: 'DESC' }, take: 50 }).then((rows) => rows.map((r) => this.view(r)));
  }

  /**
   * Builds the unsigned USDC payment from the treasury to `to`. Nothing is sent: the transaction goes
   * back to the admin to be signed outside the app.
   */
  async prepare(adminId: string, input: { to: string; amount: string; note: string }) {
    const from = stellarDepositAccount();
    if (!from) throw unavailable('Stellar payouts are not set up: STELLAR_DEPOSIT_ACCOUNT is missing.');

    const to = input.to.trim();
    // A Klyro wallet is a contract (starts with C); everything else is a plain account (starts with G).
    const toContract = StrKey.isValidContract(to);
    if (!toContract && !StrKey.isValidEd25519PublicKey(to)) throw new AppError('invalid_address', 'That isn’t a valid Stellar address (starts with G or C, 56 characters).');
    const units = stellarAmountToUnits(input.amount.trim());
    if (!units || units <= 0n) throw new AppError('invalid_amount', 'Enter an amount above 0, up to 7 decimal places.');
    if (units > BigInt(Math.round(payoutMaxUsdc() * 1e6))) throw new AppError('amount_over_limit', `One payout can’t be more than ${payoutMaxUsdc().toLocaleString('en-US')} USDC.`);

    const treasury = await loadAccount(from);
    if (!treasury) throw unavailable('The treasury account isn’t on Stellar yet.');
    if (usdcBalanceUnits(treasury) < units) throw conflict('insufficient_treasury', 'The treasury doesn’t hold enough USDC for that payout.');

    // A plain wallet must exist and trust USDC, or Stellar rejects the payment on submit. A contract
    // (Klyro) takes USDC through the token contract, so it needs neither.
    if (!toContract) {
      const dest = await loadAccount(to);
      if (!dest) throw new AppError('no_account', 'That wallet isn’t on Stellar yet. It needs to be funded first.');
      const trusts = dest.balances.some((b) => b.asset_code === 'USDC' && b.asset_issuer === STELLAR_USDC_ISSUER);
      if (!trusts) throw new AppError('no_trustline', 'That wallet doesn’t accept USDC yet. It needs a USDC trustline first.');
    }

    // Exact decimal from the integer units (6 decimal places), padded to Stellar's 7.
    const amount = `${units / 1_000_000n}.${(units % 1_000_000n).toString().padStart(6, '0')}0`;
    const tx = toContract
      ? await this.contractTransfer(from, treasury.sequence, to, units)
      : new TransactionBuilder(new Account(from, treasury.sequence), { fee: FEE_STROOPS, networkPassphrase: this.passphrase })
          .addOperation(Operation.payment({ destination: to, asset: new Asset('USDC', STELLAR_USDC_ISSUER), amount }))
          .setTimeout(PAYOUT_TTL_SECS)
          .build();

    const expiresAt = new Date(Date.now() + PAYOUT_TTL_SECS * 1000);
    const row = await this.payouts.save(
      this.payouts.create({
        status: 'prepared',
        toAddress: to,
        amount,
        note: input.note.trim(),
        txHash: Buffer.from(tx.hash()).toString('hex'),
        stellarHash: null,
        preparedById: adminId,
        paidById: null,
        expiresAt,
        paidAt: null,
      }),
    );
    await this.audit.log(adminId, 'Prepared USDC payout', `${to.slice(0, 8)}…${to.slice(-4)}`, input.note.trim() || 'Owner payout', { payoutId: row.id, amount });
    return { ...this.view(row), from, xdr: tx.toXDR() };
  }

  /**
   * Submits a signed copy of a prepared payout. The signed transaction must be the one prepared (same hash),
   * so nothing else can be pushed through under this record.
   */
  async submit(adminId: string, id: string, signedXdr: string) {
    const row = await this.payouts.findOneBy({ id });
    if (!row) throw notFound('payout');
    if (row.status !== 'prepared') throw conflict('payout_not_open', `This payout is ${row.status}. Prepare a new one to pay.`);
    if (row.expiresAt.getTime() < Date.now()) {
      await this.payouts.update({ id, status: 'prepared' }, { status: 'expired' });
      throw conflict('payout_expired', 'This payout expired before it was submitted. Prepare a new one.');
    }

    let tx: Transaction;
    try {
      const parsed = TransactionBuilder.fromXDR(signedXdr.trim(), this.passphrase);
      if (!(parsed instanceof Transaction)) throw new Error('not a plain transaction');
      tx = parsed;
    } catch {
      throw new AppError('invalid_xdr', 'That isn’t a valid signed Stellar transaction.');
    }
    if (Buffer.from(tx.hash()).toString('hex') !== row.txHash) {
      throw new AppError('wrong_transaction', 'That transaction isn’t this payout. Sign the one that was prepared.');
    }

    // Claim it first, so two submits of the same payout can't both go out.
    const claim = await this.payouts.update({ id, status: 'prepared' }, { status: 'sending' });
    if (!claim.affected) throw conflict('payout_not_open', 'This payout is already being sent.');

    try {
      const res = isContractCall(tx) ? await this.submitContract(tx) : await new Horizon.Server(horizonUrl()).submitTransaction(tx);
      await this.payouts.update(
        { id },
        { status: 'paid', stellarHash: res.hash, paidById: adminId, paidAt: new Date() },
      );
      await this.audit.log(adminId, 'Sent USDC payout', `${row.toAddress.slice(0, 8)}…${row.toAddress.slice(-4)}`, row.note || 'Owner payout', { payoutId: id, stellarHash: res.hash, amount: row.amount });
      return { ...this.view({ ...row, status: 'paid', stellarHash: res.hash, paidById: adminId, paidAt: new Date() }) };
    } catch (e) {
      // Put it back so the signers can look and try again; the hash only goes through once. If the network
      // may have taken it, leave it in 'sending' so nobody resends it blind.
      if (e instanceof SubmitError && e.sent) {
        throw new AppError('stellar_unknown', `Stellar hasn’t confirmed this payment yet (${e.hash ?? 'no hash'}). Check the transaction on Stellar before doing anything else.`);
      }
      await this.payouts.update({ id }, { status: 'prepared' });
      const codes = (e as { response?: { data?: { extras?: { result_codes?: { transaction?: string; operations?: string[] } } } } })?.response?.data?.extras?.result_codes;
      this.log.warn(`payout ${id} rejected: ${errMsg(e)} ${JSON.stringify(codes ?? {})}`);
      const detail = codes ? [codes.transaction, ...(codes.operations ?? [])].filter(Boolean).join(', ') : errMsg(e);
      throw new AppError('stellar_rejected', `Stellar rejected the payment: ${detail}. Check the signatures and try again.`);
    }
  }

  private view(r: StellarPayout) {
    return {
      id: r.id,
      status: r.status,
      to: r.toAddress,
      amount: r.amount,
      note: r.note,
      stellarHash: r.stellarHash,
      expiresAt: r.expiresAt.toISOString(),
      paidAt: r.paidAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    };
  }
}
