import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity.js';

export type PayoutStatus = 'prepared' | 'sending' | 'paid' | 'expired';

/**
 * A USDC payment from the treasury multisig to an outside wallet. The app builds the unsigned
 * transaction; signers sign it outside the app; the app submits it and records the Stellar hash.
 */
@Entity('stellar_payouts')
export class StellarPayout extends BaseEntity {
  @Index()
  @Column({ type: 'varchar', length: 16 })
  status: PayoutStatus;

  @Column({ type: 'varchar', length: 56 })
  toAddress: string;

  /** Decimal USDC, e.g. "125.5". */
  @Column({ type: 'numeric', precision: 20, scale: 7 })
  amount: string;

  @Column({ type: 'varchar', length: 200 })
  note: string;

  /** Hash of the unsigned transaction. A signed copy must match it to be submitted. */
  @Column({ type: 'varchar', length: 64 })
  txHash: string;

  /** Set once Horizon accepts the transaction. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  stellarHash: string | null;

  @Column({ type: 'uuid' })
  preparedById: string;

  @Column({ type: 'uuid', nullable: true })
  paidById: string | null;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  paidAt: Date | null;
}
