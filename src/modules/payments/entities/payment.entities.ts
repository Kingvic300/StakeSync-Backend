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

export type CreditKind = 'welcome' | 'purchase' | 'staked' | 'join_fee' | 'payout' | 'refund' | 'grant';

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

  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amount: bigint;

  /** Idempotency: one entry per grant, stake, payout or refund. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 160 })
  ref: string;
}

export type PurchaseStatus = 'pending' | 'paid' | 'failed' | 'mismatch' | 'expired';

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

  @Column({ type: 'varchar', length: 44 })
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
