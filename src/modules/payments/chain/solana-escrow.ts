import { Injectable } from '@nestjs/common';
import { PublicKey, type TransactionInstruction } from '@solana/web3.js';
import { bitSet, programErrorCode, SolanaService, type ChainChallenge, type ChainParticipant } from '../solana/solana.service.js';
import { EscrowChain, type ChainOp, type CreateResult, type EscrowArgs, type EscrowChallenge, type EscrowParticipant, type Outcome, type WalletTx } from './escrow-chain.js';

const pk = (a: string) => new PublicKey(a);
const op = (ix: TransactionInstruction) => ix as unknown as ChainOp;
const ix = (o: ChainOp) => o as unknown as TransactionInstruction;
const big = (v: { toString(): string }) => BigInt(v.toString());

/** The Solana program behind the chain-neutral interface. A thin wrapper: SolanaService does the work. */
@Injectable()
export class SolanaEscrow extends EscrowChain {
  readonly kind = 'solana' as const;
  readonly sponsorFeeSupported = true;
  // Anchor custom errors: 6000 + the variant's position in the program's error enum.
  readonly errors = { AlreadyRecorded: 6014, PeriodProtected: 6015, PeriodNotOver: 6013, NotOpen: 6006, AlreadySettled: 6024, NotDisputed: 6021 };

  constructor(readonly solana: SolanaService) {
    super();
  }

  get network() {
    return this.solana.cluster;
  }
  get ready() {
    return this.solana.ready;
  }
  get hasVerifier() {
    return Boolean(this.solana.verifier);
  }
  get platformAddress() {
    return this.solana.platform?.publicKey.toBase58() ?? null;
  }
  get treasuryAddress() {
    return this.solana.treasury?.toBase58() ?? null;
  }
  get contractId() {
    return this.solana.program.programId.toBase58();
  }

  isWalletAddress(address: string) {
    try {
      return PublicKey.isOnCurve(pk(address).toBytes());
    } catch {
      return false;
    }
  }

  ownsRef(ref: string) {
    try {
      pk(ref);
      return true;
    } catch {
      return false;
    }
  }

  explorerAddress(address: string) {
    const c = this.solana.cluster;
    return `https://explorer.solana.com/address/${address}${c === 'mainnet-beta' ? '' : `?cluster=${c}`}`;
  }

  errorCode(e: unknown) {
    return programErrorCode(e);
  }

  // ---------- platform-signed ----------

  async createChallenge(id: bigint, a: EscrowArgs, previousSig: string | null): Promise<CreateResult> {
    const pda = this.solana.pdas.challenge(this.solana.requirePlatform().publicKey, id);
    // Idempotent: a previous attempt may have landed.
    let sig = previousSig;
    if (!(await this.solana.fetchChallenge(pda))) sig = await this.solana.send([await this.solana.createChallengeIx(id, a)]);
    return { ref: pda.toBase58(), vault: this.solana.pdas.vault(pda).toBase58(), sig };
  }

  async recordPeriodOp(ref: string, user: string, period: number, outcome: Outcome) {
    return op(await this.solana.recordPeriodIx(pk(ref), pk(user), period, outcome));
  }
  async resolveDisputeOp(ref: string, user: string, period: number, upheld: boolean) {
    return op(await this.solana.resolveDisputeIx(pk(ref), pk(user), period, upheld));
  }
  async settleParticipantOp(ref: string, user: string) {
    return op(await this.solana.settleParticipantIx(pk(ref), pk(user)));
  }
  async cancelOp(ref: string) {
    return op(await this.solana.cancelIx(pk(ref)));
  }
  async finalizeOps(ref: string) {
    return (await this.solana.finalizeIxs(pk(ref))).map(op);
  }
  send(ops: ChainOp[], opts?: { verifier?: boolean }) {
    return this.solana.send(ops.map(ix), opts?.verifier && this.solana.verifier ? [this.solana.verifier] : []);
  }
  platformTransfer(to: string, amount: bigint) {
    const platform = this.solana.requirePlatform().publicKey;
    return this.solana.send(this.solana.usdcTransferIxs(platform, pk(to), amount, platform));
  }

  // ---------- people's wallets ----------

  participantRef(ref: string, user: string) {
    return this.solana.pdas.participant(pk(ref), pk(user)).toBase58();
  }

  private async wallet(ixs: TransactionInstruction[]): Promise<WalletTx> {
    return { chain: 'solana', ...(await this.solana.buildForWallet(ixs)) };
  }

  async joinTx(ref: string, user: string, stake: bigint, rulesHash: Buffer) {
    return this.wallet([await this.solana.joinIx(pk(ref), pk(user), stake, rulesHash)]);
  }
  async freezeTx(ref: string, user: string, first: number) {
    return this.wallet([await this.solana.useFreezeIx(pk(ref), pk(user), first)]);
  }
  async openDisputeTx(ref: string, user: string, period: number) {
    return this.wallet([await this.solana.openDisputeIx(pk(ref), pk(user), period)]);
  }
  async withdrawTx(kind: 'claim' | 'refund', ref: string, user: string) {
    return this.wallet(await this.solana.withdrawIxs(kind, pk(ref), pk(user), this.solana.requirePlatform().publicKey));
  }
  async reclaimTx(ref: string, sponsor: string) {
    return this.wallet(await this.solana.reclaimSponsorshipIxs(pk(ref), pk(sponsor), this.solana.requirePlatform().publicKey));
  }
  async sponsorTx(ref: string, sponsor: string, amount: bigint, fee: bigint) {
    const platform = this.solana.requirePlatform().publicKey;
    const owner = pk(sponsor);
    return this.wallet([await this.solana.sponsorIx(pk(ref), owner, amount), ...(fee > 0n ? this.solana.usdcTransferIxs(owner, platform, fee, platform) : [])]);
  }
  async transferTx(from: string, to: string, amount: bigint) {
    return this.wallet(this.solana.usdcTransferIxs(pk(from), pk(to), amount, pk(from)));
  }
  confirmExternal(sig: string) {
    return this.solana.confirmExternal(sig);
  }
  verifyTransfer(sig: string, from: string, to: string, amount: bigint) {
    return this.solana.verifyUsdcTransfer(sig, pk(from), pk(to), amount);
  }
  verifySponsor(sig: string, sponsor: string, ref: string, _vault: string, amount: bigint) {
    // The vault's owner is the challenge PDA.
    return this.solana.verifyUsdcTransfer(sig, pk(sponsor), pk(ref), amount);
  }

  // ---------- reads ----------

  async fetchChallenge(ref: string): Promise<EscrowChallenge | null> {
    const c: ChainChallenge | null = await this.solana.fetchChallenge(pk(ref));
    if (!c) return null;
    return {
      status: c.status.open ? 'open' : c.status.settled ? 'settled' : 'cancelled',
      participantCount: c.participantCount,
      settledCount: c.settledCount,
      finisherCount: c.finisherCount,
      openDisputes: c.openDisputes,
      sponsorPool: big(c.sponsorPool),
      rewardPerFinisher: big(c.rewardPerFinisher),
      treasuryAmount: big(c.treasuryAmount),
      joinFees: big(c.joinFees),
      feeBps: c.feeBps,
      joinFeeBps: c.joinFeeBps,
    };
  }

  async fetchParticipant(ref: string, user: string): Promise<EscrowParticipant | null> {
    const p: ChainParticipant | null = await this.solana.fetchParticipant(pk(ref), pk(user));
    if (!p) return null;
    return {
      stake: big(p.stake),
      joinFee: big(p.joinFee),
      penalty: big(p.penalty),
      frozen: Array.from({ length: p.frozen.length * 8 }, (_, i) => i).filter((i) => bitSet(p.frozen, i)),
      freezeUsed: p.freezeUsed,
      settled: p.settled,
      completed: p.completed,
      claimed: p.claimed,
    };
  }

  async fetchConfig() {
    const c = await this.solana.fetchConfig();
    if (!c) return null;
    return { admin: c.admin.toBase58(), verifier: c.verifier.toBase58(), treasury: c.treasury.toBase58(), feeBps: c.feeBps, joinFeeBps: c.joinFeeBps, paused: c.paused };
  }

  usdcBalance(owner: string) {
    return this.solana.usdcBalance(pk(owner));
  }
  escrowBalance(_ref: string, vault: string) {
    return this.solana.tokenAccountBalance(pk(vault));
  }
  async nativeBalance(owner: string) {
    return (await this.solana.solBalance(pk(owner))) / 1e9;
  }
}
