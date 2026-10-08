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
  | 'deposit'
  | 'withdrawal';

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
}

/** Local-currency top-up through Paystack, credited as USDC to the person's managed wallet. */
@Entity('fiat_deposits')
export class FiatDeposit extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 40 })
  reference: string;

  @Column({ type: 'varchar', length: 3 })
  currency: string;

  /** Minor units (kobo, pesewas, cents). */
  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amountMinor: bigint;

  /** Local units per 1 USDC at quote time. */
  @Column({ type: 'numeric', precision: 18, scale: 6 })
  rate: string;

  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  feeUnits: bigint;

  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  usdcUnits: bigint;

  @Column({ type: 'varchar', length: 8 })
  method: 'bank' | 'card';

  @Column({ type: 'varchar', length: 12, default: 'initialized' })
  status: 'initialized' | 'paid' | 'credited' | 'failed';

  @Column({ type: 'varchar', length: 100, nullable: true })
  creditSig: string | null;

  @Column({ type: 'varchar', nullable: true })
  failureReason: string | null;
}

@Entity('payout_accounts')
export class PayoutAccount extends BaseEntity {
  @Index({ unique: true })
  @Column('uuid')
  userId: string;

  @Column({ type: 'varchar', length: 12 })
  bankCode: string;

  @Column({ type: 'varchar', length: 80 })
  bankName: string;

  /** Encrypted full number; only the last four are ever returned. */
  @Column({ type: 'text' })
  accountNumber: string;

  @Column({ type: 'varchar', length: 4 })
  last4: string;

  @Column({ type: 'varchar', length: 120 })
  accountName: string;

  @Column({ type: 'varchar', length: 3, default: 'NGN' })
  currency: string;

  @Column({ type: 'varchar', length: 40, nullable: true })
  recipientCode: string | null;

  /** Cash-outs wait a cooling-off period after the account changes (withdrawal protection). */
  @Column({ type: 'timestamptz' })
  changedAt: Date;
}

@Entity('withdrawals')
export class Withdrawal extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  usdcUnits: bigint;

  @Column({ type: 'varchar', length: 3 })
  currency: string;

  @Column({ type: 'numeric', precision: 20, scale: 0, transformer: bigintColumn })
  amountMinor: bigint;

  @Column({ type: 'numeric', precision: 18, scale: 6 })
  rate: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 40 })
  reference: string;

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status: 'pending' | 'usdc_received' | 'paid' | 'failed' | 'reversed';

  @Column({ type: 'varchar', length: 100, nullable: true })
  transferSig: string | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  providerTransferCode: string | null;

  @Column({ type: 'varchar', nullable: true })
  failureReason: string | null;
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
