import { Column, Entity, Index, Unique } from 'typeorm';
import { BaseEntity } from '../../../common/base.entity.js';

/**
 * Someone searched for an app we don't check yet and asked for it. One row per person per app, so
 * counting rows counts people. Admins see the most wanted apps to decide what to build next.
 */
@Entity('integration_requests')
@Unique(['userId', 'key'])
export class IntegrationRequest extends BaseEntity {
  @Column('uuid')
  userId: string;

  /** Normalised name used to group requests: "Strava", "strava " and "STRAVA" are one app. */
  @Index()
  @Column({ type: 'varchar', length: 40 })
  key: string;

  /** The name as the person typed it. */
  @Column({ type: 'varchar', length: 40 })
  name: string;

  /** What they'd want checked, if they said. */
  @Column({ type: 'varchar', length: 300, default: '' })
  note: string;
}
