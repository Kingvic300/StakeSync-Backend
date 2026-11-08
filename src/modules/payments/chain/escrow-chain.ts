/**
 * The escrow contract, whichever chain this API runs on (CHAIN=solana or CHAIN=stellar). One API
 * serves one chain, the same way devnet and mainnet are separate APIs, so callers never mix them.
 *
 * Everything here is in the app's units: USDC with 6 decimals, addresses as strings. Each adapter
 * converts at its boundary (Stellar's USDC has 7 decimals).
 */

export type ChainKind = 'solana' | 'stellar';
export type Outcome = 'verified' | 'missed' | 'excused';

export interface EscrowArgs {
  rulesHash: Buffer;
  stakeMin: bigint;
  stakeMax: bigint;
  startTs: number;
  periodSecs: number;
  periodCount: number;
  requiredPeriods: number;
  joinDeadline: number;
  disputeWindowSecs: number;
  freeStrikes: number;
  penaltyBps: [number, number, number];
  freezePeriods: number;
  maxParticipants: number;
  forfeitsToFinishers: boolean;
}

export interface EscrowChallenge {
  status: 'open' | 'settled' | 'cancelled';
  participantCount: number;
  settledCount: number;
  finisherCount: number;
  openDisputes: number;
  sponsorPool: bigint;
  rewardPerFinisher: bigint;
  treasuryAmount: bigint;
  joinFees: bigint;
  feeBps: number;
  joinFeeBps: number;
}

export interface EscrowParticipant {
  stake: bigint;
  joinFee: bigint;
  penalty: bigint;
  /** Periods covered by the participant's freeze, in order. */
  frozen: number[];
  freezeUsed: boolean;
  settled: boolean;
  completed: boolean;
  claimed: boolean;
}

export interface EscrowConfig {
  admin: string;
  verifier: string;
  treasury: string;
  feeBps: number;
  joinFeeBps: number;
  paused: boolean;
}

/** An unsigned transaction for someone's own wallet. `chain` tells the app how to sign and send it. */
export interface WalletTx {
  chain: ChainKind;
  /** Solana: base64 wire transaction, already signed by the fee payer. Stellar: base64 XDR envelope. */
  transaction: string;
  lastValidBlockHeight?: number;
  /** Stellar only: the network passphrase the wallet must sign for. */
  networkPassphrase?: string;
}

/** Contract calls the backend signs itself. Opaque: only the adapter that made one can send it. */
export type ChainOp = { readonly __chainOp: true };

/** Error codes callers handle specially; each adapter maps its own numbers to these names. */
export interface EscrowErrors {
  AlreadyRecorded: number;
  PeriodProtected: number;
  PeriodNotOver: number;
  NotOpen: number;
  AlreadySettled: number;
  NotDisputed: number;
}

export type CreateResult = { ref: string; vault: string; sig: string | null } | { pendingSig: string };

export abstract class EscrowChain {
  abstract readonly kind: ChainKind;
  /** Network label for health checks and admin pages: mainnet-beta, devnet, stellar-mainnet, ... */
  abstract readonly network: string;
  /** The platform key is configured: escrows can be created and fees paid. */
  abstract readonly ready: boolean;
  abstract readonly hasVerifier: boolean;
  abstract readonly platformAddress: string | null;
  abstract readonly treasuryAddress: string | null;
  /** Program id (Solana) or contract id (Stellar). */
  abstract readonly contractId: string;
  abstract readonly errors: EscrowErrors;

  abstract isWalletAddress(address: string): boolean;
  /** A challenge's escrow reference (challengePda) is on this chain. Challenges left on an older chain fail this and are skipped. */
  abstract ownsRef(ref: string): boolean;
  abstract explorerAddress(address: string): string;
  abstract errorCode(e: unknown): number | undefined;

  // ---------- platform-signed ----------

  /**
   * Creates the challenge escrow. Idempotent: `previousSig` is what an earlier attempt returned as
   * pending, so a retry never creates a second escrow. `onPrepared` is called with the transaction
   * id before it's sent, so a crash mid-send can be resumed.
   */
  abstract createChallenge(localId: bigint, args: EscrowArgs, previousSig: string | null, onPrepared: (sig: string) => Promise<void>): Promise<CreateResult>;
  abstract recordPeriodOp(ref: string, user: string, period: number, outcome: Outcome): Promise<ChainOp>;
  abstract resolveDisputeOp(ref: string, user: string, period: number, upheld: boolean): Promise<ChainOp>;
  abstract settleParticipantOp(ref: string, user: string): Promise<ChainOp>;
  abstract cancelOp(ref: string): Promise<ChainOp>;
  abstract finalizeOps(ref: string): Promise<ChainOp[]>;
  /** Sends ops signed by the platform (and the verifier key when `verifier`). Returns the last transaction id. */
  abstract send(ops: ChainOp[], opts?: { verifier?: boolean }): Promise<string>;
  /** Platform-paid USDC transfer (organization sponsor fees). */
  abstract platformTransfer(to: string, amount: bigint): Promise<string>;

  // ---------- people's wallets ----------

  abstract participantRef(ref: string, user: string): string;
  abstract joinTx(ref: string, user: string, stake: bigint, rulesHash: Buffer): Promise<WalletTx>;
  abstract freezeTx(ref: string, user: string, firstPeriod: number): Promise<WalletTx>;
  abstract openDisputeTx(ref: string, user: string, period: number): Promise<WalletTx>;
  abstract withdrawTx(kind: 'claim' | 'refund', ref: string, user: string): Promise<WalletTx>;
  abstract reclaimTx(ref: string, sponsor: string): Promise<WalletTx>;
  /** Sponsoring, plus an organization's fee to the platform when the chain can do both in one transaction. */
  abstract sponsorTx(ref: string, sponsor: string, amount: bigint, fee: bigint): Promise<WalletTx>;
  /** Whether `sponsorTx` can carry an organization fee. */
  abstract readonly sponsorFeeSupported: boolean;
  abstract transferTx(from: string, to: string, amount: bigint): Promise<WalletTx>;
  /** Waits for a transaction someone's wallet sent. True once it succeeded, false if not seen yet; throws if it failed. */
  abstract confirmExternal(sig: string): Promise<boolean>;
  /** The transaction moved at least `amount` USDC from `from` to `to`. */
  abstract verifyTransfer(sig: string, from: string, to: string, amount: bigint): Promise<boolean>;
  /** The transaction sponsored challenge `ref` with at least `amount` from `sponsor`. */
  abstract verifySponsor(sig: string, sponsor: string, ref: string, vault: string, amount: bigint): Promise<boolean>;

  // ---------- reads ----------

  abstract fetchChallenge(ref: string): Promise<EscrowChallenge | null>;
  abstract fetchParticipant(ref: string, user: string): Promise<EscrowParticipant | null>;
  abstract fetchConfig(): Promise<EscrowConfig | null>;
  abstract usdcBalance(owner: string): Promise<bigint>;
  /** USDC held for one challenge, or null when it can't be read. */
  abstract escrowBalance(ref: string, vault: string): Promise<bigint | null>;
  /** The chain's native coin (SOL or XLM) in whole units, for the admin liquidity view. */
  abstract nativeBalance(owner: string): Promise<number | null>;
}
