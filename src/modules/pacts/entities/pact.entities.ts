import { Column, Entity, Index, JoinColumn, ManyToOne, type Relation, Unique } from 'typeorm';
import { BaseEntity } from '../../../common/base.entity.js';
import { User } from '../../users/entities/user.entities.js';

export const PACT_RHYTHMS = ['weekly', 'biweekly', 'monthly'] as const;
export type PactRhythm = (typeof PACT_RHYTHMS)[number];
export type PactStatus = 'active' | 'paused' | 'completed' | 'ended' | 'cancelled';

export const PACT_ANSWERS = ['yes', 'partly', 'no'] as const;
export type PactAnswer = (typeof PACT_ANSWERS)[number];

/** A goal someone writes down, with regular check-ins by email until its deadline (Goal Pact). */
@Entity('pacts')
@Index(['status', 'nextCheckInAt'])
export class Pact extends BaseEntity {
  @Index()
  @Column('uuid')
  ownerId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'owner_id' })
  owner?: Relation<User>;

  @Column({ type: 'varchar', length: 2000 })
  goal: string;

  /** Why it matters to them. Private: partners never see it. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  reason: string | null;

  @Column({ type: 'varchar', length: 10 })
  rhythm: PactRhythm;

  /** The owner's timezone name (Africa/Lagos) when they made the pact. Check-ins go out at 9:00 am there. */
  @Column({ type: 'varchar', length: 64 })
  timezone: string;

  /** The day it was made, in `timezone` (YYYY-MM-DD). Check-in days are counted from it. */
  @Column({ type: 'date' })
  startsOn: string;

  /** Last day, in `timezone` (YYYY-MM-DD). The final check-in goes out that morning. */
  @Column({ type: 'date' })
  deadline: string;

  @Column({ type: 'varchar', length: 10, default: 'active' })
  status: PactStatus;

  /** Null once the final check-in is out, and while the pact isn't active. */
  @Column({ type: 'timestamptz', nullable: true })
  nextCheckInAt: Date | null;

  /** Last resume after a pause: misses before it no longer count towards the next pause. */
  @Column({ type: 'timestamptz', nullable: true })
  resumedAt: Date | null;

  @Column({ default: false })
  showOnProfile: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  finishedAt: Date | null;
}

export type PactPartnerStatus = 'invited' | 'accepted' | 'declined' | 'expired' | 'left' | 'removed';

/** Someone the owner asked to keep them accountable. No account needed: their emailed link is their access. */
@Entity('pact_partners')
@Index(['pactId', 'email'], { unique: true, where: `status IN ('invited', 'accepted')` })
export class PactPartner extends BaseEntity {
  @Index()
  @Column('uuid')
  pactId: string;

  @ManyToOne(() => Pact, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'pact_id' })
  pact?: Relation<Pact>;

  @Column({ type: 'varchar', length: 320 })
  email: string;

  /** Given when they accept. */
  @Column({ type: 'varchar', length: 80, nullable: true })
  name: string | null;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  userId: string | null;

  @Column({ type: 'varchar', length: 10, default: 'invited' })
  status: PactPartnerStatus;

  /** sha256 of the token in their links. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 64 })
  tokenHash: string;

  @Column({ type: 'timestamptz' })
  invitedAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  respondedAt: Date | null;
}

@Entity('pact_check_ins')
@Unique(['pactId', 'dueAt'])
export class PactCheckIn extends BaseEntity {
  @Column('uuid')
  pactId: string;

  @ManyToOne(() => Pact, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'pact_id' })
  pact?: Relation<Pact>;

  @Column({ type: 'timestamptz' })
  dueAt: Date;

  @Column({ default: false })
  isFinal: boolean;

  @Index()
  @Column({ type: 'varchar', length: 10, default: 'waiting' })
  status: 'waiting' | 'answered' | 'missed';

  @Column({ type: 'varchar', length: 6, nullable: true })
  answer: PactAnswer | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  note: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  answeredAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  missedAt: Date | null;

  /** Answered after it had been marked missed. */
  @Column({ default: false })
  isLate: boolean;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 64 })
  tokenHash: string;
}

export const PACT_REACTIONS = ['cheer', 'nudge'] as const;
export type PactReactionType = (typeof PACT_REACTIONS)[number];

@Entity('pact_reactions')
@Unique(['checkInId', 'partnerId'])
export class PactReaction extends BaseEntity {
  @Column('uuid')
  checkInId: string;

  @ManyToOne(() => PactCheckIn, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'check_in_id' })
  checkIn?: Relation<PactCheckIn>;

  @Column('uuid')
  partnerId: string;

  @ManyToOne(() => PactPartner, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'partner_id' })
  partner?: Relation<PactPartner>;

  @Column({ type: 'varchar', length: 5 })
  type: PactReactionType;
}

export type PactEmailType = 'invite' | 'check_in' | 'final' | 'reminder' | 'update' | 'missed' | 'reaction' | 'changed' | 'paused' | 'summary';

/** What a queued email needs beyond its pact and check-in. */
export interface PactEmailData {
  partnerId?: string;
  reactionId?: string;
  /** "changed": the terms before and after the edit. */
  before?: PactTerms;
  after?: PactTerms;
}
export type PactTerms = Pick<Pact, 'goal' | 'rhythm' | 'deadline'>;

/**
 * Outbox: a row is written in the same transaction as the change it announces, then sent. The unique
 * key means a job that runs twice can't send the same email twice.
 */
@Entity('pact_emails')
@Index(['status', 'nextAttemptAt'])
export class PactEmail extends BaseEntity {
  @Index()
  @Column('uuid')
  pactId: string;

  @ManyToOne(() => Pact, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'pact_id' })
  pact?: Relation<Pact>;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  checkInId: string | null;

  @ManyToOne(() => PactCheckIn, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'check_in_id' })
  checkIn?: Relation<PactCheckIn>;

  @Column({ type: 'varchar', length: 320 })
  recipient: string;

  @Column({ type: 'varchar', length: 10 })
  type: PactEmailType;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 160 })
  uniqueKey: string;

  /** skipped: no longer true by the time it would have gone out (a reminder for an answered check-in). */
  @Column({ type: 'varchar', length: 10, default: 'queued' })
  status: 'queued' | 'sending' | 'sent' | 'skipped' | 'failed';

  @Column({ type: 'jsonb', default: {} })
  data: PactEmailData;

  @Column({ type: 'int', default: 0 })
  attempts: number;

  /** When to try next; while sending, when that attempt started. */
  @Column({ type: 'timestamptz' })
  nextAttemptAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  sentAt: Date | null;
}

/** Addresses that asked never to be invited to a pact again. */
@Entity('pact_invite_blocks')
export class PactInviteBlock extends BaseEntity {
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 320 })
  email: string;
}
