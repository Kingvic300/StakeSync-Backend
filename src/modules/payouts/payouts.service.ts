import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Account, Asset, Horizon, Operation, StrKey, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { Repository } from 'typeorm';
import { AppError, conflict, errMsg, notFound, unavailable } from '../../common/errors.js';
import { AuditService } from '../../core/audit.service.js';
import { horizonUrl, STELLAR_USDC_ISSUER, stellarAmountToUnits, stellarDepositAccount } from '../credits/stellar-deposits.js';
import { type PayoutStatus, StellarPayout } from './payout.entities.js';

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

  constructor(
    @InjectRepository(StellarPayout) private readonly payouts: Repository<StellarPayout>,
    private readonly audit: AuditService,
    config: ConfigService,
  ) {
    this.passphrase = config.get<string>('stellar.passphrase')!;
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
    if (!StrKey.isValidEd25519PublicKey(to)) throw new AppError('invalid_address', 'That isn’t a valid Stellar address (starts with G, 56 characters).');
    const units = stellarAmountToUnits(input.amount.trim());
    if (!units || units <= 0n) throw new AppError('invalid_amount', 'Enter an amount above 0, up to 7 decimal places.');
    if (units > BigInt(Math.round(payoutMaxUsdc() * 1e6))) throw new AppError('amount_over_limit', `One payout can’t be more than ${payoutMaxUsdc().toLocaleString('en-US')} USDC.`);

    const treasury = await loadAccount(from);
    if (!treasury) throw unavailable('The treasury account isn’t on Stellar yet.');
    if (usdcBalanceUnits(treasury) < units) throw conflict('insufficient_treasury', 'The treasury doesn’t hold enough USDC for that payout.');

    // The receiving wallet must exist and trust USDC, or Stellar rejects the payment on submit.
    const dest = await loadAccount(to);
    if (!dest) throw new AppError('no_account', 'That wallet isn’t on Stellar yet. It needs to be funded first.');
    const trusts = dest.balances.some((b) => b.asset_code === 'USDC' && b.asset_issuer === STELLAR_USDC_ISSUER);
    if (!trusts) throw new AppError('no_trustline', 'That wallet doesn’t accept USDC yet. It needs a USDC trustline first.');

    // Exact decimal from the integer units (6 decimal places), padded to Stellar's 7.
    const amount = `${units / 1_000_000n}.${(units % 1_000_000n).toString().padStart(6, '0')}0`;
    const tx = new TransactionBuilder(new Account(from, treasury.sequence), { fee: FEE_STROOPS, networkPassphrase: this.passphrase })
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
      const server = new Horizon.Server(horizonUrl());
      const res = await server.submitTransaction(tx);
      await this.payouts.update(
        { id },
        { status: 'paid', stellarHash: res.hash, paidById: adminId, paidAt: new Date() },
      );
      await this.audit.log(adminId, 'Sent USDC payout', `${row.toAddress.slice(0, 8)}…${row.toAddress.slice(-4)}`, row.note || 'Owner payout', { payoutId: id, stellarHash: res.hash, amount: row.amount });
      return { ...this.view({ ...row, status: 'paid', stellarHash: res.hash, paidById: adminId, paidAt: new Date() }) };
    } catch (e) {
      // Put it back so the signers can look and try again; the hash only goes through once.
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
