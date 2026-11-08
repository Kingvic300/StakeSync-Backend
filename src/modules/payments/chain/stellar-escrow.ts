import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Account,
  Address,
  Contract,
  FeeBumpTransaction,
  Keypair,
  nativeToScVal,
  rpc,
  scValToNative,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { AppError, unavailable } from '../../../common/errors.js';
import { EscrowChain, type ChainOp, type CreateResult, type EscrowArgs, type EscrowChallenge, type EscrowConfig, type EscrowParticipant, type Outcome, type WalletTx } from './escrow-chain.js';

/** Stellar USDC has 7 decimals; the app counts in 6. */
const toChain = (units: bigint) => units * 10n;
const fromChain = (stroops: bigint) => stroops / 10n;

/** The Soroban contract's error enum (contracts/stake-sync/src/errors.rs). */
export const STELLAR_ERRORS: Record<number, string> = {
  1: 'Paused', 2: 'NotAdmin', 3: 'FeeTooHigh', 5: 'InvalidRules', 6: 'StartInPast', 7: 'NotOpen', 8: 'JoinClosed', 9: 'ChallengeFull',
  10: 'StakeOutOfRange', 11: 'RulesMismatch', 13: 'PeriodOutOfRange', 14: 'PeriodNotOver', 15: 'AlreadyRecorded', 16: 'PeriodProtected',
  17: 'FreezeUnavailable', 18: 'FreezeInvalid', 19: 'NotDisputable', 20: 'DisputeWindowClosed', 21: 'AlreadyDisputed', 22: 'NotDisputed',
  23: 'TooEarlyToSettle', 24: 'DisputesOpen', 25: 'AlreadySettled', 26: 'NotAllSettled', 27: 'NotSettled', 28: 'AlreadyClaimed',
  29: 'NothingToClaim', 30: 'TooLateToCancel', 31: 'NotAllowedToCancel', 32: 'NotCancelled', 33: 'CannotReclaim', 34: 'ZeroAmount',
  35: 'Overflow', 36: 'TooManyDisputes', 40: 'ChallengeNotFound', 41: 'ParticipantNotFound', 42: 'AlreadyJoined', 43: 'SponsorshipNotFound',
  44: 'InsufficientEscrow',
};

/** A contract call that failed, with the contract's error code when there is one. */
export class StellarChainError extends Error {
  readonly code?: number;
  readonly errorName?: string;
  constructor(message: string, code?: number) {
    super(code !== undefined ? `${STELLAR_ERRORS[code] ?? `Error #${code}`}: ${message}` : message);
    this.code = code;
    this.errorName = code !== undefined ? STELLAR_ERRORS[code] : undefined;
  }
}

/**
 * Our contract's error code from a simulation's event log. Errors raised by other contracts (the USDC
 * token, say) use their own numbering, so only events from `contractId` count.
 */
const contractCode = (text: string, contractId: string) => {
  for (const m of text.matchAll(/contract:(C[A-Z2-7]{55}), topics:\[error, Error\(Contract, #(\d+)\)/g)) {
    if (m[1] === contractId) return Number(m[2]);
  }
  return undefined;
};

interface Call {
  /** Contract to call; defaults to the escrow. */
  contract?: string;
  fn: string;
  args: xdr.ScVal[];
}
type Op = Call & { __chainOp: true };

const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const u64 = (n: number | bigint) => nativeToScVal(BigInt(n), { type: 'u64' });
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const addr = (a: string) => new Address(a).toScVal();
/** A contracttype struct: a map with symbol keys in sorted order. */
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k] })),
  );

const OUTCOME: Record<Outcome, number> = { verified: 0, missed: 1, excused: 2 };
/**
 * The only escrow functions the platform pays for on someone's behalf. Admin and verifier calls
 * would fail anyway without those keys, but the platform would still pay their fee.
 */
const WALLET_FUNCTIONS = new Set(['join', 'use_freeze', 'open_dispute', 'claim', 'refund_cancelled', 'reclaim_sponsorship', 'sponsor']);
const STATUS = ['open', 'settled', 'cancelled'] as const;
/** How long a prepared transaction stays valid. */
const TX_TIMEOUT = 300;

/**
 * The Soroban escrow contract. The platform key pays every fee: it sends its own calls, and wraps
 * calls signed by the verifier or by people's wallets in a fee bump, so nobody needs XLM for fees.
 */
@Injectable()
export class StellarEscrow extends EscrowChain {
  private readonly log = new Logger('Stellar');
  readonly kind = 'stellar' as const;
  // Soroban allows one contract call per transaction, so a sponsorship can't also carry a fee transfer.
  readonly sponsorFeeSupported = false;
  readonly errors = { AlreadyRecorded: 15, PeriodProtected: 16, PeriodNotOver: 14, NotOpen: 7, AlreadySettled: 25, NotDisputed: 22 };
  readonly network: string;
  readonly contractId: string;
  readonly usdc: string;
  readonly passphrase: string;
  readonly server: rpc.Server;
  private readonly platform?: Keypair;
  private readonly verifier?: Keypair;
  private readonly treasury: string | null;
  private readonly inclusionFee: string;
  /** Most a fee bump may pay for one wallet transaction, in stroops. */
  private readonly maxFee: bigint;
  /** One transaction at a time per source account, so sequence numbers never collide. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(config: ConfigService) {
    super();
    const net = config.get<string>('stellar.network') ?? 'mainnet';
    this.network = `stellar-${net}`;
    this.passphrase = config.get<string>('stellar.passphrase')!;
    this.server = new rpc.Server(config.get<string>('stellar.rpcUrl')!, { allowHttp: false });
    this.contractId = config.get<string>('stellar.contractId')!;
    this.usdc = config.get<string>('stellar.usdcSac')!;
    const secret = (s?: string) => (s ? Keypair.fromSecret(s.trim()) : undefined);
    this.platform = secret(config.get('stellar.platformSecret'));
    this.verifier = secret(config.get('stellar.verifierSecret'));
    this.treasury = config.get<string>('stellar.treasury') || null;
    this.inclusionFee = String(config.get<number>('stellar.inclusionFee') ?? 1_000);
    this.maxFee = BigInt(config.get<number>('stellar.maxFeeStroops') ?? 5_000_000);
    if (!this.platform) this.log.warn('STELLAR_PLATFORM_SECRET missing: escrow creation and fee paying are disabled.');
    if (!this.verifier) this.log.warn('STELLAR_VERIFIER_SECRET missing: results cannot be recorded on-chain.');
  }

  get ready() {
    return Boolean(this.platform);
  }
  get hasVerifier() {
    return Boolean(this.verifier);
  }
  get platformAddress() {
    return this.platform?.publicKey() ?? null;
  }
  get treasuryAddress() {
    return this.treasury;
  }

  private requirePlatform() {
    if (!this.platform) throw unavailable('Payments are being set up. Please try again later.');
    return this.platform;
  }

  isWalletAddress(address: string) {
    return StrKey.isValidEd25519PublicKey(address);
  }

  /** Stellar challenges have a numeric id from the contract; Solana ones have a base58 address. */
  ownsRef(ref: string) {
    return /^\d+$/.test(ref);
  }

  explorerAddress(address: string) {
    const net = this.network === 'stellar-mainnet' ? 'public' : 'testnet';
    return `https://stellar.expert/explorer/${net}/${address.startsWith('C') ? 'contract' : 'account'}/${address}`;
  }

  errorCode(e: unknown) {
    if (e instanceof StellarChainError) return e.code;
    return contractCode(e instanceof Error ? e.message : String(e), this.contractId);
  }

  // ---------- building and sending ----------

  private call(fn: string, args: xdr.ScVal[], contract = this.contractId): Op {
    return { contract, fn, args, __chainOp: true };
  }

  private serial<T>(source: string, run: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(source) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(run);
    this.queues.set(source, next);
    return next;
  }

  /** Simulates and assembles a call from `source`. Simulation failures carry the contract's error code. */
  private async prepare(source: string, c: Call) {
    const account = await this.server.getAccount(source).catch(() => {
      throw new AppError('stellar_account_missing', 'This Stellar wallet isn’t activated yet. Send it at least 2 XLM and add USDC, then try again.');
    });
    const tx = new TransactionBuilder(account, { fee: this.inclusionFee, networkPassphrase: this.passphrase })
      .addOperation(new Contract(c.contract ?? this.contractId).call(c.fn, ...c.args))
      .setTimeout(TX_TIMEOUT)
      .build();
    try {
      return await this.server.prepareTransaction(tx);
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      throw new StellarChainError(`${c.fn} simulation failed: ${text.slice(0, 300)}`, contractCode(text, this.contractId));
    }
  }

  /** Read-only call: simulated, never sent. */
  private async view<T>(c: Call): Promise<T> {
    const source = new Account(this.platform?.publicKey() ?? Keypair.random().publicKey(), '0');
    const tx = new TransactionBuilder(source, { fee: '100', networkPassphrase: this.passphrase })
      .addOperation(new Contract(c.contract ?? this.contractId).call(c.fn, ...c.args))
      .setTimeout(TX_TIMEOUT)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new StellarChainError(`${c.fn}: ${sim.error.slice(0, 300)}`, contractCode(sim.error, this.contractId));
    return scValToNative(sim.result!.retval) as T;
  }

  /** Sends a signed transaction and waits for the result. */
  private async submit(tx: Transaction | FeeBumpTransaction) {
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
      const detail = sent.errorResult?.result.type ?? sent.status;
      throw new StellarChainError(`transaction ${sent.hash} rejected: ${detail}`);
    }
    const res = await this.server.pollTransaction(sent.hash, { attempts: 30, sleepStrategy: () => 1000 });
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash: sent.hash, result: res.returnValue };
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) throw new StellarChainError(`transaction ${sent.hash} failed`, this.failedCode(res));
    throw new StellarChainError(`transaction ${sent.hash} not confirmed in time`);
  }

  private failedCode(res: rpc.Api.GetFailedTransactionResponse) {
    try {
      for (const e of res.diagnosticEventsXdr ?? []) {
        // Only our contract's errors; the token contract has its own numbering.
        if (!e.event.contractId || Address.contract(Buffer.from(e.event.contractId.toXdr('raw'))).toString() !== this.contractId) continue;
        const body = e.event.body.v0;
        for (const v of [...body.topics, body.data] as unknown as { type?: string; error?: { type?: string; contractCode?: number } }[]) {
          if (v.type === 'scvError' && v.error?.type === 'sceContract' && v.error.contractCode !== undefined) return v.error.contractCode;
        }
      }
    } catch {
      // No diagnostics; the code stays unknown.
    }
    return undefined;
  }

  /** A transaction from `signer`, sent with the platform paying (fee bump when the signer isn't the platform). */
  private async sendAs(signer: Keypair, c: Call) {
    const platform = this.requirePlatform();
    return this.serial(signer.publicKey(), async () => {
      const tx = await this.prepare(signer.publicKey(), c);
      tx.sign(signer);
      if (signer.publicKey() === platform.publicKey()) return this.submit(tx);
      return this.submit(this.feeBump(tx));
    });
  }

  private feeBump(inner: Transaction) {
    const platform = this.requirePlatform();
    const bump = TransactionBuilder.buildFeeBumpTransaction(platform, String(Number(this.inclusionFee) * 2), inner, this.passphrase);
    bump.sign(platform);
    return bump;
  }

  // ---------- platform-signed ----------

  async createChallenge(_localId: bigint, a: EscrowArgs, previousSig: string | null, onPrepared: (sig: string) => Promise<void>): Promise<CreateResult> {
    const platform = this.requirePlatform();
    // A previous attempt: use its result, or wait until it can no longer land before trying again.
    if (previousSig) {
      const [hash, until] = previousSig.split('@');
      const res = await this.server.getTransaction(hash);
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return this.created(hash, res.returnValue);
      if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND && Date.now() / 1000 < Number(until ?? 0) + 30) return { pendingSig: previousSig };
    }
    const args = struct({
      rules_hash: xdr.ScVal.scvBytes(a.rulesHash),
      stake_min: i128(toChain(a.stakeMin)),
      stake_max: i128(toChain(a.stakeMax)),
      start_ts: u64(a.startTs),
      period_secs: u64(a.periodSecs),
      period_count: u32(a.periodCount),
      required_periods: u32(a.requiredPeriods),
      join_deadline: u64(a.joinDeadline),
      dispute_window_secs: u64(a.disputeWindowSecs),
      free_strikes: u32(a.freeStrikes),
      // All three steps, so the ladder means exactly what it does on Solana.
      penalty_bps: xdr.ScVal.scvVec(a.penaltyBps.map(u32)),
      freeze_periods: u32(a.freezePeriods),
      max_participants: u32(a.maxParticipants),
      forfeits_to_finishers: xdr.ScVal.scvBool(a.forfeitsToFinishers),
    });
    return this.serial(platform.publicKey(), async () => {
      const tx = await this.prepare(platform.publicKey(), this.call('create_challenge', [addr(platform.publicKey()), args]));
      tx.sign(platform);
      const hash = Buffer.from(tx.hash()).toString('hex');
      await onPrepared(`${hash}@${tx.timeBounds?.maxTime ?? 0}`);
      const res = await this.submit(tx);
      return this.created(res.hash, res.result);
    });
  }

  private created(hash: string, result?: xdr.ScVal): CreateResult {
    const id = result ? (scValToNative(result) as bigint) : null;
    if (id === null) throw new StellarChainError(`create_challenge ${hash} returned no id`);
    return { ref: id.toString(), vault: this.contractId, sig: hash };
  }

  async recordPeriodOp(ref: string, user: string, period: number, outcome: Outcome) {
    return this.call('record_period', [u64(BigInt(ref)), addr(user), u32(period), u32(OUTCOME[outcome])]) as ChainOp & Op;
  }
  async resolveDisputeOp(ref: string, user: string, period: number, upheld: boolean) {
    return this.call('resolve_dispute', [u64(BigInt(ref)), addr(user), u32(period), xdr.ScVal.scvBool(upheld)]) as ChainOp & Op;
  }
  async settleParticipantOp(ref: string, user: string) {
    return this.call('settle_participant', [u64(BigInt(ref)), addr(user)]) as ChainOp & Op;
  }
  async cancelOp(ref: string) {
    return this.call('cancel_challenge', [u64(BigInt(ref)), addr(this.requirePlatform().publicKey())]) as ChainOp & Op;
  }
  async finalizeOps(ref: string) {
    return [this.call('finalize', [u64(BigInt(ref))]) as ChainOp & Op];
  }

  /** One contract call per Soroban transaction, so ops go one after another. */
  async send(ops: ChainOp[], opts?: { verifier?: boolean }) {
    const signer = opts?.verifier ? this.verifier : this.requirePlatform();
    if (!signer) throw unavailable('The verifier key isn’t configured.');
    let last = '';
    for (const o of ops as unknown as Op[]) last = (await this.sendAs(signer, o)).hash;
    return last;
  }

  async platformTransfer(to: string, amount: bigint) {
    const platform = this.requirePlatform();
    return (await this.sendAs(platform, this.call('transfer', [addr(platform.publicKey()), addr(to), i128(toChain(amount))], this.usdc))).hash;
  }

  // ---------- people's wallets ----------

  participantRef(ref: string, user: string) {
    return `${ref}:${user}`;
  }

  /** Prepared with the person's account as source; they sign it, then POST /chain/submit adds the fee. */
  private async walletTx(user: string, c: Call): Promise<WalletTx> {
    const tx = await this.prepare(user, c);
    return { chain: 'stellar', transaction: tx.toXDR(), networkPassphrase: this.passphrase };
  }

  joinTx(ref: string, user: string, stake: bigint, rulesHash: Buffer) {
    return this.walletTx(user, this.call('join', [u64(BigInt(ref)), addr(user), i128(toChain(stake)), xdr.ScVal.scvBytes(rulesHash)]));
  }
  freezeTx(ref: string, user: string, first: number) {
    return this.walletTx(user, this.call('use_freeze', [u64(BigInt(ref)), addr(user), u32(first)]));
  }
  openDisputeTx(ref: string, user: string, period: number) {
    return this.walletTx(user, this.call('open_dispute', [u64(BigInt(ref)), addr(user), u32(period)]));
  }
  withdrawTx(kind: 'claim' | 'refund', ref: string, user: string) {
    return this.walletTx(user, this.call(kind === 'claim' ? 'claim' : 'refund_cancelled', [u64(BigInt(ref)), addr(user)]));
  }
  reclaimTx(ref: string, sponsor: string) {
    return this.walletTx(sponsor, this.call('reclaim_sponsorship', [u64(BigInt(ref)), addr(sponsor)]));
  }
  sponsorTx(ref: string, sponsor: string, amount: bigint) {
    return this.walletTx(sponsor, this.call('sponsor', [u64(BigInt(ref)), addr(sponsor), i128(toChain(amount))]));
  }
  transferTx(from: string, to: string, amount: bigint) {
    return this.walletTx(from, this.call('transfer', [addr(from), addr(to), i128(toChain(amount))], this.usdc));
  }

  /**
   * Adds the platform's fee to a transaction a person's wallet signed, and sends it. Only calls to the
   * escrow, or USDC transfers out of the signer's own wallet, from one of `wallets`, are paid for.
   */
  async submitSigned(xdrBase64: string, wallets: string[]) {
    let tx: Transaction;
    try {
      const parsed = TransactionBuilder.fromXDR(xdrBase64, this.passphrase);
      if (parsed instanceof FeeBumpTransaction) throw new Error('fee bump');
      tx = parsed;
    } catch {
      throw new AppError('invalid_transaction', 'That transaction couldn’t be read. Please try again.');
    }
    if (!wallets.includes(tx.source)) throw new AppError('invalid_transaction', 'That transaction isn’t from one of your linked wallets.');
    if (tx.operations.length !== 1 || tx.operations[0].type !== 'invokeHostFunction') throw new AppError('invalid_transaction', 'That isn’t a Stake-Sync transaction.');
    const fn = tx.operations[0].func;
    if (fn.type !== 'hostFunctionTypeInvokeContract') throw new AppError('invalid_transaction', 'That isn’t a Stake-Sync transaction.');
    const call = fn.invokeContract;
    const contract = Address.fromScAddress(call.contractAddress).toString();
    const name = call.functionName.toString();
    const allowed =
      (contract === this.contractId && WALLET_FUNCTIONS.has(name)) ||
      (contract === this.usdc && name === 'transfer' && Address.fromScVal(call.args[0]).toString() === tx.source);
    if (!allowed) throw new AppError('invalid_transaction', 'That isn’t a Stake-Sync transaction.');
    if (BigInt(tx.fee) > this.maxFee) throw new AppError('invalid_transaction', 'That transaction’s fee is too high.');
    if (!tx.signatures.length) throw new AppError('invalid_transaction', 'That transaction isn’t signed yet.');
    const bump = this.feeBump(tx);
    const sent = await this.server.sendTransaction(bump);
    if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
      const detail = sent.errorResult?.result.type ?? sent.status;
      this.log.warn(`wallet transaction ${sent.hash} rejected: ${detail}`);
      throw new AppError('transaction_rejected', detail === 'txBadSeq' ? 'That transaction is out of date. Please try again.' : 'The Stellar network didn’t accept that transaction. Nothing was charged. Please try again.');
    }
    return { signature: sent.hash };
  }

  async confirmExternal(sig: string) {
    const res = await this.server.pollTransaction(sig, { attempts: 30, sleepStrategy: () => 1000 });
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return true;
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) throw new StellarChainError(`transaction ${sig} failed`, this.failedCode(res));
    return false;
  }

  /** The single contract call a successful transaction made, or null. */
  private async callOf(sig: string) {
    const res = await this.server.getTransaction(sig);
    if (res.status !== rpc.Api.GetTransactionStatus.SUCCESS) return null;
    const env = res.envelopeXdr;
    const tx = env.type === 'envelopeTypeTxFeeBump' ? env.feeBump.tx.innerTx.v1.tx : env.type === 'envelopeTypeTx' ? env.v1.tx : null;
    if (!tx || tx.operations.length !== 1) return null;
    const body = tx.operations[0].body;
    if (body.type !== 'invokeHostFunction') return null;
    const fn = body.invokeHostFunctionOp.hostFunction;
    if (fn.type !== 'hostFunctionTypeInvokeContract') return null;
    const call = fn.invokeContract;
    return { contract: Address.fromScAddress(call.contractAddress).toString(), fn: call.functionName.toString(), args: call.args.map((a) => scValToNative(a) as unknown) };
  }

  async verifyTransfer(sig: string, from: string, to: string, amount: bigint) {
    const c = await this.callOf(sig);
    return !!c && c.contract === this.usdc && c.fn === 'transfer' && c.args[0] === from && c.args[1] === to && (c.args[2] as bigint) >= toChain(amount);
  }

  async verifySponsor(sig: string, sponsor: string, ref: string, _vault: string, amount: bigint) {
    const c = await this.callOf(sig);
    return !!c && c.contract === this.contractId && c.fn === 'sponsor' && String(c.args[0]) === ref && c.args[1] === sponsor && (c.args[2] as bigint) >= toChain(amount);
  }

  // ---------- reads ----------

  private async orNull<T>(p: Promise<T>, notFound: number) {
    try {
      return await p;
    } catch (e) {
      if (this.errorCode(e) === notFound) return null;
      throw e;
    }
  }

  async fetchChallenge(ref: string): Promise<EscrowChallenge | null> {
    type Raw = Record<string, bigint | number | boolean | string>;
    const c = await this.orNull(this.view<Raw>(this.call('get_challenge', [u64(BigInt(ref))])), 40);
    if (!c) return null;
    const n = (k: string) => Number(c[k]);
    const b = (k: string) => fromChain(BigInt(c[k] as bigint));
    return {
      status: STATUS[n('status')] ?? 'open',
      participantCount: n('participant_count'),
      settledCount: n('settled_count'),
      finisherCount: n('finisher_count'),
      openDisputes: n('open_disputes'),
      sponsorPool: b('sponsor_pool'),
      rewardPerFinisher: b('reward_per_finisher'),
      treasuryAmount: b('treasury_amount'),
      joinFees: b('join_fees'),
      feeBps: n('fee_bps'),
      joinFeeBps: n('join_fee_bps'),
    };
  }

  async fetchParticipant(ref: string, user: string): Promise<EscrowParticipant | null> {
    type Raw = Record<string, bigint | number | boolean | string>;
    const p = await this.orNull(this.view<Raw>(this.call('get_participant', [u64(BigInt(ref)), addr(user)])), 41);
    if (!p) return null;
    const frozen = BigInt(p.frozen as bigint);
    return {
      stake: fromChain(BigInt(p.stake as bigint)),
      joinFee: fromChain(BigInt(p.join_fee as bigint)),
      penalty: fromChain(BigInt(p.penalty as bigint)),
      frozen: Array.from({ length: 128 }, (_, i) => i).filter((i) => (frozen >> BigInt(i)) & 1n),
      freezeUsed: Boolean(p.freeze_used),
      settled: Boolean(p.settled),
      completed: Boolean(p.completed),
      claimed: Boolean(p.claimed),
    };
  }

  async fetchConfig(): Promise<EscrowConfig | null> {
    const c = await this.view<Record<string, string | number | boolean>>(this.call('get_config', []));
    return { admin: String(c.admin), verifier: String(c.verifier), treasury: String(c.treasury), feeBps: Number(c.fee_bps), joinFeeBps: Number(c.join_fee_bps), paused: Boolean(c.paused) };
  }

  async usdcBalance(owner: string) {
    try {
      return fromChain(BigInt(await this.view<bigint>(this.call('balance', [addr(owner)], this.usdc))));
    } catch {
      return 0n; // no USDC trustline yet
    }
  }

  async escrowBalance(ref: string) {
    try {
      const c = await this.view<Record<string, bigint>>(this.call('get_challenge', [u64(BigInt(ref))]));
      return fromChain(BigInt(c.balance));
    } catch {
      return null;
    }
  }

  async nativeBalance(owner: string) {
    try {
      const a = await this.server.getAccountEntry(owner);
      return Number(a.balance) / 1e7;
    } catch {
      return null;
    }
  }
}
