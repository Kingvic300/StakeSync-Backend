import { Column, Entity, Index, Unique } from 'typeorm';
import { BaseEntity } from '../../common/base.entity.js';

/**
 * Someone asking to get into a private challenge or an organization. The host (or an org owner or
 * admin) approves or declines. Approved for a challenge: they can open it and join (accepting the
 * rules and staking themselves). Approved for an org: they become a member.
 */
@Entity('join_requests')
@Unique(['targetKind', 'targetId', 'userId'])
@Index(['targetKind', 'targetId', 'status'])
export class JoinRequest extends BaseEntity {
  @Column({ type: 'varchar', length: 10 })
  targetKind: 'challenge' | 'org';

  @Column('uuid')
  targetId: string;

  @Index()
  @Column('uuid')
  userId: string;

  @Column({ type: 'varchar', length: 10, default: 'pending' })
  status: 'pending' | 'approved' | 'declined';

  /** A note to the host: who they are, why they want in. */
  @Column({ type: 'varchar', length: 280, nullable: true })
  message: string | null;

  @Column({ type: 'uuid', nullable: true })
  decidedById: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  decidedAt: Date | null;
}
