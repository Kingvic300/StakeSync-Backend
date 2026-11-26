import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/base.entity.js';

/** An address refused at the door: scanners probing for secrets, or blocked by an admin. */
@Entity('blocked_ips')
export class BlockedIp extends BaseEntity {
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 64 })
  ip: string;

  @Column({ type: 'varchar', length: 300 })
  reason: string;

  /** 'auto': blocked by the request monitor. 'admin': added by hand. */
  @Column({ type: 'varchar', length: 10, default: 'auto' })
  source: 'auto' | 'admin';

  /** Null blocks for good. */
  @Column({ type: 'timestamptz', nullable: true })
  expiresAt: Date | null;

  /** Requests refused since it was blocked. */
  @Column({ type: 'int', default: 0 })
  hits: number;

  @Column({ type: 'uuid', nullable: true })
  createdById: string | null;

  /** Locked: blocked for good, and it can't be unblocked until a super admin takes the lock off. */
  @Column({ type: 'boolean', default: false })
  locked: boolean;

  @Column({ type: 'uuid', nullable: true })
  lockedById: string | null;
}
