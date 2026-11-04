import { Column, Entity, Index, Unique } from 'typeorm';
import { BaseEntity } from '../../common/base.entity.js';
import type { QuizQuestion } from '../challenges/entities/challenge.entities.js';

export type BookFormat = 'pdf' | 'docx' | 'txt' | 'md';

/**
 * A book a host uploaded for a reading challenge. The file stays in the database (it's only ever
 * served to the host and the people in the challenge) next to its text, page by page, which the
 * reader shows for non-PDF books and the AI reads to write quizzes.
 */
@Entity('reading_books')
export class ReadingBook extends BaseEntity {
  @Index()
  @Column('uuid')
  ownerId: string;

  @Column({ type: 'varchar', length: 160 })
  title: string;

  @Column({ type: 'varchar', length: 4 })
  format: BookFormat;

  @Column({ type: 'int' })
  pageCount: number;

  @Column({ type: 'int' })
  sizeBytes: number;

  /** Pages with selectable text. A scanned PDF has none, so AI can't write its quizzes. */
  @Column({ type: 'int', default: 0 })
  textPages: number;

  @Column({ type: 'text', array: true, default: '{}', select: false })
  pages: string[];

  @Column({ type: 'bytea', select: false })
  data: Buffer;
}

/** A few pages of a PDF book, stored on their own so the reader can load the book chunk by chunk. */
@Entity('reading_book_chunks')
@Unique(['bookId', 'index'])
export class ReadingBookChunk extends BaseEntity {
  @Index()
  @Column('uuid')
  bookId: string;

  /** 0-based: chunk n holds pages n × CHUNK_PAGES + 1 onwards. */
  @Column({ type: 'int' })
  index: number;

  @Column({ type: 'int' })
  firstPage: number;

  @Column({ type: 'int' })
  lastPage: number;

  @Column({ type: 'int' })
  sizeBytes: number;

  @Column({ type: 'bytea', select: false })
  data: Buffer;
}

/**
 * One person's reading on one day: active time (only counted while the reader is open and they
 * answer the "still reading?" check every 10 minutes), the pages they opened, and quiz tries.
 */
@Entity('reading_progress')
@Unique(['participantId', 'period'])
export class ReadingProgress extends BaseEntity {
  @Index()
  @Column('uuid')
  participantId: string;

  @Index()
  @Column('uuid')
  challengeId: string;

  @Column('uuid')
  userId: string;

  @Column({ type: 'int' })
  period: number;

  @Column({ type: 'int', default: 0 })
  activeSecs: number;

  @Column({ type: 'timestamptz', nullable: true })
  lastPingAt: Date | null;

  /** When the last "still reading?" check was answered (or reading started). */
  @Column({ type: 'timestamptz', nullable: true })
  lastCheckAt: Date | null;

  /** An open check: asked at, and the token the answer must carry. */
  @Column({ type: 'timestamptz', nullable: true })
  checkAskedAt: Date | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  checkToken: string | null;

  @Column({ type: 'int', default: 0 })
  checksPassed: number;

  @Column({ type: 'int', default: 0 })
  checksMissed: number;

  @Column({ type: 'int', array: true, default: '{}' })
  pagesSeen: number[];

  @Column({ type: 'int', default: 0 })
  quizAttempts: number;

  @Column({ type: 'int', nullable: true })
  bestScore: number | null;

  @Column({ type: 'timestamptz', nullable: true })
  passedAt: Date | null;
}

/** Quiz questions the AI wrote for one day of a challenge, kept so everyone gets the same ones. */
@Entity('reading_quizzes')
@Unique(['challengeId', 'period'])
export class ReadingQuiz extends BaseEntity {
  @Index()
  @Column('uuid')
  challengeId: string;

  @Column({ type: 'int' })
  period: number;

  @Column({ type: 'jsonb' })
  questions: QuizQuestion[];
}
