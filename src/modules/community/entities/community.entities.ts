import { Column, Entity, Index, Unique } from 'typeorm';
import { BaseEntity } from '../../../common/base.entity.js';

@Entity('messages')
export class Message extends BaseEntity {
  @Index()
  @Column('uuid')
  challengeId: string;

  @Index()
  @Column('uuid')
  authorId: string;

  @Column({ type: 'varchar', length: 2000 })
  body: string;

  @Column({ type: 'uuid', nullable: true })
  replyToId: string | null;

  /** A photo posted with the message: a private storage key, served only to people in the chat. */
  @Column({ type: 'jsonb', nullable: true })
  image: { key: string; w: number; h: number } | null;

  @Column({ type: 'uuid', array: true, default: '{}' })
  mentions: string[];

  @Column({ default: false })
  pinned: boolean;

  /** "joined": a line in the chat when someone joins ("Tolu joined"), with no text of its own. */
  @Column({ type: 'varchar', length: 10, default: 'text' })
  kind: 'text' | 'joined';

  /** Posted by the creator, an org moderator or a Stake-Sync admin as an announcement. */
  @Column({ default: false })
  announcement: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  editedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  hiddenAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  hiddenById: string | null;

  @Column({ type: 'varchar', nullable: true })
  hiddenReason: string | null;
}

@Entity('reactions')
@Unique(['messageId', 'userId', 'emoji'])
export class Reaction extends BaseEntity {
  @Index()
  @Column('uuid')
  messageId: string;

  @Column('uuid')
  userId: string;

  @Column({ type: 'varchar', length: 16 })
  emoji: string;
}

/** "Delete for me": a message hidden from one person's view only. The message stays for everyone else. */
@Entity('message_hides')
@Unique(['messageId', 'userId'])
export class MessageHide extends BaseEntity {
  @Index()
  @Column('uuid')
  messageId: string;

  @Index()
  @Column('uuid')
  userId: string;
}

@Entity('reports')
@Unique(['kind', 'targetId', 'reporterId'])
export class Report extends BaseEntity {
  @Column({ type: 'varchar', length: 10 })
  kind: 'message' | 'account' | 'challenge';

  @Index()
  @Column('uuid')
  targetId: string;

  /** The person the report is about (message author, account, challenge creator). */
  @Index()
  @Column('uuid')
  subjectUserId: string;

  @Column({ type: 'uuid', nullable: true })
  challengeId: string | null;

  @Column('uuid')
  reporterId: string;

  @Column({ type: 'varchar', length: 40 })
  reason: string;

  @Column({ type: 'varchar', length: 1000, default: '' })
  detail: string;

  @Index()
  @Column({ type: 'varchar', length: 10, default: 'open' })
  status: 'open' | 'actioned' | 'dismissed';

  @Column({ type: 'varchar', nullable: true })
  resolution: string | null;

  /**
   * Message reports: the whole challenge chat as it was when reported, so moderators see the context
   * even if messages are later edited or deleted.
   */
  @Column({ type: 'jsonb', nullable: true })
  context: ReportThread | null;
}

export interface ReportThread {
  challengeId: string;
  messages: { id: string; at: string; author: { name: string; handle: string } | null; body: string; image: boolean; hidden: boolean }[];
  /** True when the chat was longer than the snapshot keeps (the newest part is kept). */
  truncated: boolean;
}

/** "Samuel completed Day 17", "Hailey moved into the top 10" (PRD §12). */
@Entity('feed_items')
export class FeedItem extends BaseEntity {
  @Index()
  @Column('uuid')
  challengeId: string;

  @Column({ type: 'uuid', nullable: true })
  userId: string | null;

  @Column({ type: 'varchar', length: 10 })
  kind: 'day' | 'rank' | 'milestone' | 'share';

  @Column({ type: 'varchar', length: 280 })
  text: string;

  /** One milestone per key, so repeated jobs don't duplicate items. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 160, nullable: true })
  dedupeKey: string | null;
}

/** Chat restriction. challengeId null means everywhere. */
@Entity('chat_mutes')
export class ChatMute extends BaseEntity {
  @Index()
  @Column('uuid')
  userId: string;

  @Column({ type: 'uuid', nullable: true })
  challengeId: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  until: Date | null;

  @Column({ type: 'varchar' })
  reason: string;

  @Column('uuid')
  byId: string;
}
