import type { TopupChainId } from '../../credits/wallet-topups.js';
import { Column, Entity, Index, PrimaryColumn, Unique, UpdateDateColumn } from 'typeorm';
import { BaseEntity } from '../../../common/base.entity.js';
import { bigintColumn } from '../../../common/money.js';

export type LedgerKind =
  | 'stake_deposited'
  | 'stake_returned'
  | 'reward_claimed'
  | 'refund'
  | 'sponsored'
  | 'sponsorship_reclaimed'
  | 'penalty'
  | 'join_fee'
  | 'sponsor_fee'
  | 'sponsor_fee_refund'
  | 'sent'
  | 'added'
  | 'cashed_out';

/** Money history shown in the wallet (PRD §16). Amount is signed: negative leaves the person's wallet. */
@Entity('ledger_entries')
export class LedgerEntry extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  challengeId: string | null;

  @Column({ type: 'varchar', length: 24 })
  kind: LedgerKind;

  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amount: bigint;

  @Column({ type: 'varchar', length: 100, nullable: true })
  signature: string | null;

  @Column({ type: 'varchar', length: 10, default: 'confirmed' })
  status: 'pending' | 'confirmed' | 'failed';

  /** Idempotency: one entry per on-chain event or provider reference. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 160 })
  ref: string;

  /** Local-currency side of a past on-ramp top-up or cash-out, for display. */
  @Column({ type: 'numeric', precision: 24, scale: 8, nullable: true })
  fiatAmount: string | null;

  @Column({ type: 'varchar', length: 10, nullable: true })
  fiatCurrency: string | null;

  /** Plain-language status, e.g. why a purchase failed and what to do next. */
  @Column({ type: 'varchar', length: 300, nullable: true })
  detail: string | null;

  /** The provider's reference for a past on-ramp transaction, for support. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  externalRef: string | null;
}

export type CreditKind = 'welcome' | 'purchase' | 'staked' | 'join_fee' | 'sponsored' | 'sponsor_fee' | 'payout' | 'refund' | 'grant' | 'cashout' | 'cashout_back' | 'chargeback' | 'freeze_fee';

/**
 * Credits come in two buckets that never mix. 'bought' credits were paid for (NGN or USDC); they,
 * and anything won with them, can be withdrawn. 'welcome' credits (sign-up gift, admin grants) are
 * play money. A challenge runs on one bucket only, set when it's created.
 */
export type CreditBucket = 'bought' | 'welcome';

/**
 * Welcome credits: play money for credit challenges. Never withdrawable, sendable or mixed with
 * USDC. Amount is signed in the same 6-decimal units as USDC; the balance is the sum.
 */
@Entity('credit_entries')
export class CreditEntry extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Column({ type: 'uuid', nullable: true })
  challengeId: string | null;

  @Column({ type: 'varchar', length: 12 })
  kind: CreditKind;

  @Column({ type: 'varchar', length: 8, default: 'welcome' })
  bucket: CreditBucket;

  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amount: bigint;

  /** Idempotency: one entry per grant, stake, payout or refund. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 160 })
  ref: string;
}

/** disputed: the cardholder opened a chargeback. refunded: the payment was refunded. Both take the credits back. */
export type PurchaseStatus = 'pending' | 'paid' | 'failed' | 'mismatch' | 'expired' | 'disputed' | 'refunded';

/**
 * A card top-up started through Paystack. Written before the checkout opens, with the price locked
 * in, so settlement can check the payment against exactly what we asked for: reference, owner,
 * currency and amount. Each purchase credits once (pending → paid is a conditional update).
 */
@Entity('purchases')
export class Purchase extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 100 })
  reference: string;

  @Column({ type: 'varchar', length: 8 })
  currency: string;

  /** What Paystack must collect, in the currency's subunit (kobo for NGN). */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amountMinor: bigint;

  /** Credits quoted at checkout, in 6-decimal units. This is what gets added, never a recalculation. */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  credits: bigint;

  /** What Paystack reported as paid, once read back. */
  @Column({ type: 'numeric', precision: 20, scale: 0, nullable: true, transformer: bigintColumn })
  paidMinor: bigint | null;

  @Index()
  @Column({ type: 'varchar', length: 10, default: 'pending' })
  status: PurchaseStatus;

  /** Why it failed or needs a manual check. */
  @Column({ type: 'varchar', length: 300, nullable: true })
  detail: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  settledAt: Date | null;
}

export type CreditRequestStatus = 'pending' | 'approved' | 'declined';

/** A member asking for more credits; an admin approves (adding a 'grant' entry) or declines. */
@Entity('credit_requests')
@Index('UQ_credit_requests_one_pending', ['userId'], { unique: true, where: `"status" = 'pending'` })
export class CreditRequest extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  /** Asked for, in the same 6-decimal units as credit entries. */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amount: bigint;

  @Column({ type: 'varchar', length: 280 })
  reason: string;

  @Index()
  @Column({ type: 'varchar', length: 10, default: 'pending' })
  status: CreditRequestStatus;

  /** What was actually added; an admin may grant less than asked. */
  @Column({ type: 'numeric', precision: 20, scale: 0, nullable: true, transformer: bigintColumn })
  granted: bigint | null;

  @Column({ type: 'uuid', nullable: true })
  decidedById: string | null;

  @Column({ type: 'varchar', length: 280, nullable: true })
  decisionNote: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  decidedAt: Date | null;
}

@Entity('sponsor_contributions')
export class SponsorContribution extends BaseEntity {
  @Index()
  @Column('uuid')
  challengeId: string;

  @Index()
  @Column('uuid')
  sponsorUserId: string;

  @Column({ type: 'uuid', nullable: true })
  orgId: string | null;

  @Column({ type: 'varchar', length: 64 })
  wallet: string;

  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amount: bigint;

  @Column({ type: 'varchar', length: 100, nullable: true })
  signature: string | null;

  @Column({ type: 'varchar', length: 10, default: 'pending' })
  status: 'pending' | 'confirmed' | 'failed';

  @Column({ default: false })
  reclaimed: boolean;

  /**
   * Organizations pay a fee on top of what they put in the pool, in the same transaction. It waits in
   * the platform wallet: refunded if the challenge is cancelled, otherwise sent to the treasury once it ends.
   */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn, default: 0 })
  fee: bigint;

  @Column({ type: 'varchar', length: 10, default: 'none' })
  feeStatus: 'none' | 'held' | 'paid' | 'refunded';

  @Column({ type: 'varchar', length: 100, nullable: true })
  feeSignature: string | null;
}

/** Decoded program events, idempotent by (signature, index). */
@Entity('chain_events')
@Unique(['signature', 'idx'])
export class ChainEvent extends BaseEntity {
  @Column({ type: 'varchar', length: 100 })
  signature: string;

  @Column({ type: 'int' })
  idx: number;

  @Column({ type: 'bigint' })
  slot: string;

  @Index()
  @Column({ type: 'varchar', length: 32 })
  name: string;

  @Column({ type: 'jsonb' })
  data: Record<string, unknown>;

  @Column({ default: false })
  processed: boolean;
}

/** Small key/value store: indexer cursor, platform settings (penalty structures, banner, fee). */
@Entity('settings')
export class Setting {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  key: string;

  @Column({ type: 'jsonb' })
  value: unknown;

  @Column({ type: 'uuid', nullable: true })
  updatedById: string | null;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

export type PayoutCurrency = 'NGN' | 'USDC';

/**
 * Where a member wants withdrawals sent: a Nigerian bank account or a Solana USDC address.
 * Never edited: changing details means removing the old one and adding a new one, so the
 * cooling-off period after a change can't be skipped.
 */
@Entity('payout_accounts')
export class PayoutAccount extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Column({ type: 'varchar', length: 4 })
  currency: PayoutCurrency;

  @Column({ type: 'varchar', length: 12, nullable: true })
  bankCode: string | null;

  @Column({ type: 'varchar', length: 80, nullable: true })
  bankName: string | null;

  @Column({ type: 'varchar', length: 10, nullable: true })
  accountNumber: string | null;

  /** As the member typed it, until name enquiry (Rubies) confirms it. */
  @Column({ type: 'varchar', length: 120, nullable: true })
  accountName: string | null;

  /** Set once the bank confirmed the name on the account. */
  @Column({ type: 'boolean', default: false })
  nameVerified: boolean;

  @Column({ type: 'varchar', length: 64, nullable: true })
  address: string | null;

  /** Stellar memo for exchange addresses that need one. */
  @Column({ type: 'varchar', length: 28, nullable: true })
  memo: string | null;

  /** Paystack transfer recipient for this bank account, created on the first automatic payout. */
  @Column({ type: 'varchar', length: 60, nullable: true })
  recipientCode: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  removedAt: Date | null;
}

/** reversed: Paystack reported a paid transfer as reversed; the money came back and so did the credits. */
export type WithdrawalStatus = 'requested' | 'approved' | 'sending' | 'paid' | 'rejected' | 'cancelled' | 'reversed';

/**
 * A request to cash out bought credits. The credits leave the balance (a 'cashout' entry) the
 * moment it's made, so they can't be staked twice; a rejected or cancelled request puts them back
 * ('cashout_back'). The rate, amount and destination are locked in when it's made.
 * requested → approved (one admin, or two above the limit) → paid, with the bank or chain reference.
 * With Paystack Transfers on, approved → sending (transfer started) → paid, or back to approved if
 * the transfer fails, so it can be retried or rejected.
 */
@Entity('withdrawals')
export class Withdrawal extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Column('uuid')
  accountId: string;

  @Column({ type: 'varchar', length: 4 })
  currency: PayoutCurrency;

  /** Credits taken, in 6-decimal units. */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  credits: bigint;

  /** Naira per credit for NGN; 1 for USDC. */
  @Column({ type: 'numeric', precision: 14, scale: 2 })
  rate: string;

  /** Withdrawal fee kept by the platform, in 6-decimal credit units. Part of `credits`; the rest is paid out. */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn, default: 0 })
  fee: bigint;

  /** What gets sent: kobo for NGN, USDC base units for USDC. */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  payoutMinor: bigint;

  /** Copy of the payout account when the request was made. */
  @Column({ type: 'jsonb' })
  destination: { bankCode?: string | null; bankName?: string | null; accountNumber?: string | null; accountName?: string | null; address?: string | null; memo?: string | null };

  @Index()
  @Column({ type: 'varchar', length: 10, default: 'requested' })
  status: WithdrawalStatus;

  /** Admins who approved, in order. */
  @Column({ type: 'jsonb', default: () => "'[]'" })
  approvals: string[];

  /** How many approvals this one needs (1, or 2 above the limit). */
  @Column({ type: 'smallint', default: 1 })
  approvalsNeeded: number;

  @Column({ type: 'uuid', nullable: true })
  decidedById: string | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  note: string | null;

  /** Bank transfer reference or Solana signature. Unique, so one payment can't close two requests. */
  @Column({ type: 'varchar', length: 100, nullable: true })
  payoutRef: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  /** Paystack transfers tried so far; each try gets its own reference. */
  @Column({ type: 'smallint', default: 0 })
  transferAttempts: number;
}

/**
 * usdc: Solana USDC to a derived address. stellar: Stellar USDC to the treasury with a personal memo.
 * A chain id (solana, base, ...): USDC from the person's wallet on that chain, tagged with their memo.
 */
export type DepositProvider = 'rubies' | 'paystack' | 'usdc' | 'stellar' | 'veil' | 'klyro' | TopupChainId;

/**
 * Where a member sends money to buy credits: their own Rubies account number (naira by bank
 * transfer) or their own Solana deposit address (USDC). One of each per person. The USDC address
 * is derived from DEPOSIT_SEED and `derivationIndex`; no private key is stored.
 */
@Entity('deposit_accounts')
@Unique(['userId', 'provider'])
export class DepositAccount extends BaseEntity {
  @Column('uuid')
  userId: string;

  @Column({ type: 'varchar', length: 8 })
  provider: DepositProvider;

  /** Rubies account number, or the Solana owner address, or a Klyro/Veil wallet (a 56-character Stellar address). */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 64 })
  address: string;

  /** Rubies: bank and account name to show. USDC: the token account that receives it. */
  @Column({ type: 'varchar', length: 80, nullable: true })
  bankName: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  accountName: string | null;

  @Column({ type: 'varchar', length: 44, nullable: true })
  tokenAccount: string | null;

  @Column({ type: 'integer', nullable: true })
  derivationIndex: number | null;

  /** Paystack: the customer code the account number belongs to; incoming transfers name it. */
  @Column({ type: 'varchar', length: 60, nullable: true })
  externalRef: string | null;

  /** USDC: when money last arrived that hasn't been moved to the treasury yet. */
  @Column({ type: 'timestamptz', nullable: true })
  sweepDueAt: Date | null;
}

/**
 * Money that arrived at a deposit account and was turned into bought credits, once per
 * provider transaction (`externalId`: Rubies session id, or Solana signature + address).
 */
@Entity('deposits')
@Unique(['provider', 'externalId'])
export class Deposit extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Column({ type: 'varchar', length: 8 })
  provider: DepositProvider;

  @Column({ type: 'varchar', length: 140 })
  externalId: string;

  /** Kobo for naira, base units for USDC. */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amountMinor: bigint;

  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  credits: bigint;

  /** Naira per credit for Rubies; 1 for USDC. */
  @Column({ type: 'numeric', precision: 14, scale: 2 })
  rate: string;

  /** Who sent it, as the provider reported it. For support and risk checks. */
  @Column({ type: 'varchar', length: 160, nullable: true })
  sender: string | null;
}

/**
 * A wallet top-up from another chain the app reported before the chain had confirmed it. A job
 * re-checks these, so the credits arrive even if the person closed the app while it confirmed.
 */
@Entity('pending_topups')
@Unique(['chain', 'txId'])
export class PendingTopup extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Column({ type: 'varchar', length: 8 })
  chain: TopupChainId;

  @Column({ type: 'varchar', length: 100 })
  txId: string;

  @Column({ type: 'integer', default: 0 })
  attempts: number;
}

export type RefundCaseStatus = 'open' | 'resolved';
export type RefundResolution = 'refunded' | 'credited' | 'dismissed';

/**
 * Money that reached a company account but couldn't be turned into credits automatically: a coin
 * other than USDC, a missing or unknown memo, less than the 1-credit minimum, a bank transfer with no
 * buy price set, or one that matches no member. An admin refunds it, credits it by hand, or dismisses
 * it. One case per provider transaction.
 */
@Entity('refund_cases')
@Unique(['provider', 'externalId'])
export class RefundCase extends BaseEntity {
  @Column({ type: 'varchar', length: 8 })
  provider: string;

  @Column({ type: 'varchar', length: 140 })
  externalId: string;

  /** The member it probably belongs to, when we know. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  userId: string | null;

  /** In the asset's major units, as received (e.g. "12.5", "5000.00"). */
  @Column({ type: 'varchar', length: 40 })
  amount: string;

  /** USDC, XLM, NGN, or the asset code that arrived. */
  @Column({ type: 'varchar', length: 16 })
  asset: string;

  /** Who sent it (address or bank details), for the refund. */
  @Column({ type: 'varchar', length: 160, nullable: true })
  sender: string | null;

  /** Memo or tag it carried, if any. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  memo: string | null;

  @Column({ type: 'varchar', length: 300 })
  reason: string;

  @Index()
  @Column({ type: 'varchar', length: 10, default: 'open' })
  status: RefundCaseStatus;

  @Column({ type: 'varchar', length: 10, nullable: true })
  resolution: RefundResolution | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  note: string | null;

  /** Refund transaction hash or bank reference. */
  @Column({ type: 'varchar', length: 140, nullable: true })
  reference: string | null;

  @Column({ type: 'uuid', nullable: true })
  resolvedById: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  resolvedAt: Date | null;
}

/**
 * A Veil payment the server expects: one reference per payment, issued for one person and one amount, and
 * only valid until it expires. The reference never appears on the Stellar ledger, so nobody who sees a
 * payment on the chain can claim it without the reference the person's own browser holds.
 */
@Entity('veil_intents')
export class VeilIntent extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 64 })
  reference: string;

  /** App units (6 decimals), as the person asked to pay. */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amountUnits: bigint;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  usedAt: Date | null;

  /** Klyro: the payment request that pays this reference. Null for Veil and for intents made before it was stored. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 64, nullable: true })
  requestId: string | null;
}
