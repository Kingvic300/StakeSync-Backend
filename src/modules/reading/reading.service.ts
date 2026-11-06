import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomToken } from '../../common/crypto.js';
import { AppError, errMsg, forbidden, notFound } from '../../common/errors.js';
import { Events, type ProofSubmittedEvent } from '../../common/events.js';
import { CacheService } from '../../core/cache.service.js';
import { Challenge, Participant, type QuizQuestion, type ReadingConfig } from '../challenges/entities/challenge.entities.js';
import { currentPeriod, periodEnd } from '../challenges/schedule.js';
import { OrgMember } from '../organizations/entities/organization.entities.js';
import { ProofSubmission } from '../verification/entities/verification.entities.js';
import { bookFormat, bookPages, CHUNK_PAGES, splitPdf, titleFromName } from './books.js';
import { writeQuiz } from './quiz-ai.js';
import { ReadingBook, ReadingBookChunk, ReadingProgress, ReadingQuiz } from './reading.entities.js';

/** Seconds between "still reading?" checks. */
export const CHECK_EVERY_SECS = 600;
/** Seconds people have to answer a check before their reading time pauses. */
export const CHECK_ANSWER_SECS = 90;
/** The reader pings every 30 seconds; a longer gap (tab closed, phone locked) isn't counted. */
const MAX_PING_GAP_SECS = 75;

const secsBetween = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 1000;


const DAY_SECS = 24 * 3600;
@Injectable()
export class ReadingService {
  private readonly log = new Logger('Reading');
  /** Books being split right now, so two readers opening an old book don't split it twice. */
  private readonly splitting = new Map<string, Promise<boolean>>();

  constructor(
    @InjectRepository(ReadingBook) private readonly books: Repository<ReadingBook>,
    @InjectRepository(ReadingBookChunk) private readonly chunks: Repository<ReadingBookChunk>,
    @InjectRepository(ReadingProgress) private readonly progress: Repository<ReadingProgress>,
    @InjectRepository(ReadingQuiz) private readonly quizzes: Repository<ReadingQuiz>,
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(OrgMember) private readonly orgMembers: Repository<OrgMember>,
    @InjectRepository(ProofSubmission) private readonly proofs: Repository<ProofSubmission>,
    private readonly events: EventEmitter2,
    private readonly cache: CacheService,
  ) {}

  /** Format and size only: the book row also holds the whole file and its text, far too much to load for this. */
  private bookMeta(bookId: string) {
    return this.cache.json(`book-meta:${bookId}`, DAY_SECS, () => this.books.findOne({ where: { id: bookId }, select: { id: true, format: true, title: true } }));
  }

  // ---------- books (hosts) ----------

  async upload(userId: string, file: { buffer: Buffer; originalname: string }) {
    const format = bookFormat(file.buffer, file.originalname);
    const pages = await bookPages(file.buffer, format);
    const textPages = pages.filter((p) => p.replace(/\s/g, '').length >= 40).length;
    const saved = await this.books.save(
      this.books.create({ ownerId: userId, title: titleFromName(file.originalname), format, pageCount: pages.length, sizeBytes: file.buffer.length, textPages, pages, data: file.buffer }),
    );
    // Stored in small chunks too, so readers load a few pages at a time.
    if (format === 'pdf') await this.storeChunks(saved.id, file.buffer);
    return this.bookView(saved);
  }

  /** Splits a PDF into chunks and stores them. False if the PDF can't be split (the reader then uses the whole file). */
  private async storeChunks(bookId: string, data: Buffer) {
    try {
      const parts = await splitPdf(data);
      for (const c of parts) {
        await this.chunks
          .createQueryBuilder()
          .insert()
          .values({ bookId, index: c.index, firstPage: c.firstPage, lastPage: c.lastPage, sizeBytes: c.data.length, data: c.data })
          .orIgnore()
          .execute();
      }
      return true;
    } catch (e) {
      this.log.warn(`splitting book ${bookId} failed: ${errMsg(e)}`);
      return false;
    }
  }

  /** Books uploaded before chunking are split the first time someone reads them. */
  private ensureChunks(bookId: string) {
    const running = this.splitting.get(bookId);
    if (running) return running;
    const job = (async () => {
      if (await this.chunks.existsBy({ bookId })) return true;
      const b = await this.books.findOne({ where: { id: bookId }, select: { id: true, format: true, data: true } });
      if (!b || b.format !== 'pdf') return false;
      return this.storeChunks(bookId, b.data);
    })().finally(() => this.splitting.delete(bookId));
    this.splitting.set(bookId, job);
    return job;
  }

  /** A book its owner uploaded, for the create form. */
  async ownBook(userId: string, id: string) {
    const b = await this.books.findOneBy({ id, ownerId: userId });
    if (!b) throw notFound('book');
    return this.bookView(b);
  }

  /** AI-written draft questions for some pages, which the host edits before publishing. */
  async draftQuestions(userId: string, id: string, from: number, to: number, count: number) {
    const b = await this.books.findOne({ where: { id, ownerId: userId }, select: { id: true, pageCount: true, pages: true } });
    if (!b) throw notFound('book');
    if (from < 1 || to > b.pageCount || from > to) throw new AppError('invalid_pages', `Pick pages between 1 and ${b.pageCount}.`);
    return { questions: await writeQuiz(b.pages.slice(from - 1, to), count, `pages ${from} to ${to}`) };
  }

  private bookView(b: ReadingBook) {
    return { id: b.id, title: b.title, format: b.format, pageCount: b.pageCount, sizeBytes: b.sizeBytes, hasText: b.textPages >= Math.max(1, Math.floor(b.pageCount / 2)) };
  }

  // ---------- reading (participants) ----------

  /** The challenge, the person's participation (null for the host) and the book's settings. */
  private async access(userId: string, slug: string) {
    const c = await this.challenges.findOneBy({ slug });
    if (!c || !c.verificationConfig.reading) throw notFound('reading challenge');
    const p = await this.participants.findOneBy({ challengeId: c.id, userId });
    const host = c.creatorId === userId || (c.orgId ? ['Owner', 'Admin'].includes((await this.orgMembers.findOneBy({ orgId: c.orgId, userId }))?.role ?? '') : false);
    if (!host && (!p || p.status === 'pending' || p.status === 'refunded')) throw forbidden('Join this challenge to read its book.');
    return { c, p: p?.status === 'active' ? p : null, cfg: c.verificationConfig.reading, host };
  }

  /** Today's reading: the pages, time so far, and where the quiz stands. */
  async today(userId: string, slug: string) {
    const { c, p, cfg } = await this.access(userId, slug);
    const book = await this.bookMeta(cfg.bookId);
    const now = new Date();
    const period = currentPeriod(c, now);
    const base = {
      // PDFs load chunk by chunk: chunk n holds pages n × chunkPages + 1 onwards.
      book: { title: cfg.bookTitle, format: book?.format ?? 'pdf', pageCount: cfg.pageCount, ...(book?.format === 'pdf' ? { chunkPages: CHUNK_PAGES } : {}) },
      minMinutes: cfg.minMinutes,
      checkEverySecs: CHECK_EVERY_SECS,
      checkAnswerSecs: CHECK_ANSWER_SECS,
      plan: cfg.plan,
      quiz: { passPercent: cfg.passPercent, attempts: cfg.attempts },
    };
    // The host (not taking part) previews the whole book at any time; nothing is tracked.
    if (!p) return { ...base, day: (period ?? 0) + 1, started: now >= c.startsAt, pages: cfg.plan[period ?? 0], progress: null };
    if (period === null) return { ...base, day: null, started: now >= c.startsAt, pages: cfg.plan[0], progress: null };
    const pages = cfg.plan[period];
    const row = await this.progress.findOneBy({ participantId: p.id, period });
    return { ...base, day: period + 1, started: true, endsAt: periodEnd(c, period).toISOString(), pages, progress: this.progressView(row, cfg, pages) };
  }

  private progressView(row: ReadingProgress | null, cfg: ReadingConfig, [first, last]: [number, number]) {
    const seen = (row?.pagesSeen ?? []).filter((n) => n >= first && n <= last).length;
    const total = last - first + 1;
    const activeSecs = row?.activeSecs ?? 0;
    const unlocked = activeSecs >= cfg.minMinutes * 60 && seen >= total;
    const attemptsLeft = Math.max(0, cfg.attempts - (row?.quizAttempts ?? 0));
    return {
      activeSecs,
      pagesSeen: row?.pagesSeen.filter((n) => n >= first && n <= last) ?? [],
      pagesLeft: total - seen,
      checksPassed: row?.checksPassed ?? 0,
      checksMissed: row?.checksMissed ?? 0,
      quiz: row?.passedAt ? 'passed' : attemptsLeft === 0 ? 'failed' : unlocked ? 'ready' : 'locked',
      attemptsLeft,
      bestScore: row?.bestScore ?? null,
    };
  }

  /** Book file (PDF) or text pages (other formats), for people in the challenge and its host. */
  async file(userId: string, slug: string) {
    const { cfg } = await this.access(userId, slug);
    const meta = await this.bookMeta(cfg.bookId);
    if (!meta) throw notFound('book');
    // A book never changes once uploaded, so its bytes are kept for a day.
    const data = await this.cache.buffer(`book:${cfg.bookId}`, DAY_SECS, async () => (await this.books.findOne({ where: { id: cfg.bookId }, select: { id: true, data: true } }))?.data ?? null);
    if (!data) throw notFound('book');
    return { ...meta, data };
  }

  /** One chunk of a PDF book (a few pages), for people in the challenge and its host. */
  async chunk(userId: string, slug: string, index: number) {
    const { cfg } = await this.access(userId, slug);
    const max = Math.ceil(cfg.pageCount / CHUNK_PAGES) - 1;
    if (!Number.isInteger(index) || index < 0 || index > max) throw notFound('pages');
    const find = () => this.chunks.findOne({ where: { bookId: cfg.bookId, index }, select: { id: true, index: true, data: true } });
    // Chunks never change: every reader of this book shares one cached copy of each, for a week.
    const data = await this.cache.buffer(`chunk:${cfg.bookId}:${index}`, 7 * DAY_SECS, async () => {
      let c = await find();
      if (!c && (await this.ensureChunks(cfg.bookId))) c = await find();
      return c?.data ?? null;
    });
    if (!data) throw new AppError('no_chunks', 'This book can’t be loaded in parts. Loading the whole book instead.', HttpStatus.CONFLICT);
    return { index, data };
  }

  async pages(userId: string, slug: string, from: number, to: number) {
    const { cfg } = await this.access(userId, slug);
    if (from < 1 || to > cfg.pageCount || from > to || to - from >= 50) throw new AppError('invalid_pages', 'Ask for up to 50 pages at a time.');
    const b = await this.books.findOne({ where: { id: cfg.bookId }, select: { id: true, pages: true } });
    if (!b) throw notFound('book');
    return { from, pages: b.pages.slice(from - 1, to) };
  }

  /** Today's row for an active participant, created on first use. Only while the day is running. */
  private async todayRow(userId: string, slug: string) {
    const { c, p, cfg } = await this.access(userId, slug);
    if (!p) throw new AppError('not_participant', 'Only people taking part can log reading.');
    const period = currentPeriod(c);
    if (period === null) throw new AppError('not_running', new Date() < c.startsAt ? 'The challenge hasn’t started yet.' : 'The challenge has ended.');
    let row = await this.progress.findOneBy({ participantId: p.id, period });
    if (!row) {
      await this.progress.createQueryBuilder().insert().values({ participantId: p.id, challengeId: c.id, userId, period }).orIgnore().execute();
      row = await this.progress.findOneByOrFail({ participantId: p.id, period });
    }
    return { c, p, cfg, period, row, pages: cfg.plan[period] };
  }

  /**
   * The reader calls this every 30 seconds while it's open and visible. Time counts only between
   * close pings and while no "still reading?" check is overdue; every 10 minutes it asks one.
   * `pause` comes when the tab is hidden, closed or left: time up to now counts, then the clock
   * stops, so the next ping starts a new stretch instead of counting the time away. `pages` are the
   * pages shown for a couple of seconds since the last ping, so flipping between pings misses none.
   */
  async ping(userId: string, slug: string, page: number, pause = false, visited: number[] = []) {
    const { cfg, row, pages } = await this.todayRow(userId, slug);
    const now = new Date();
    const overdue = row.checkAskedAt && secsBetween(row.checkAskedAt, now) > CHECK_ANSWER_SECS;
    if (!overdue && row.lastPingAt) {
      const gap = secsBetween(row.lastPingAt, now);
      if (gap > 0 && gap <= MAX_PING_GAP_SECS) row.activeSecs += Math.round(gap);
    }
    row.lastPingAt = pause ? null : now;
    if (!row.lastCheckAt) row.lastCheckAt = now;
    if (!overdue) {
      const seen = new Set(row.pagesSeen);
      for (const n of [page, ...visited]) if (Number.isInteger(n) && n >= pages[0] && n <= pages[1]) seen.add(n);
      if (seen.size !== row.pagesSeen.length) row.pagesSeen = [...seen].sort((a, b) => a - b);
    }
    if (!row.checkAskedAt && secsBetween(row.lastCheckAt, now) >= CHECK_EVERY_SECS) {
      row.checkAskedAt = now;
      row.checkToken = randomToken(12);
    }
    await this.progress.save(row);
    return this.pingView(row, cfg, pages, now);
  }

  /** "I'm still reading." Late answers count as a missed check; time while it was overdue isn't counted. */
  async answerCheck(userId: string, slug: string, token: string) {
    const { cfg, row, pages } = await this.todayRow(userId, slug);
    const now = new Date();
    if (!row.checkAskedAt || row.checkToken !== token) return this.pingView(row, cfg, pages, now);
    if (secsBetween(row.checkAskedAt, now) <= CHECK_ANSWER_SECS) row.checksPassed += 1;
    else row.checksMissed += 1;
    row.checkAskedAt = null;
    row.checkToken = null;
    row.lastCheckAt = now;
    row.lastPingAt = now;
    await this.progress.save(row);
    return this.pingView(row, cfg, pages, now);
  }

  private pingView(row: ReadingProgress, cfg: ReadingConfig, pages: [number, number], now: Date) {
    const check = row.checkAskedAt && row.checkToken ? { token: row.checkToken, askedAt: row.checkAskedAt.toISOString(), overdue: secsBetween(row.checkAskedAt, now) > CHECK_ANSWER_SECS } : null;
    return { progress: this.progressView(row, cfg, pages), check };
  }

  // ---------- quiz ----------

  private async questionsFor(c: Challenge, cfg: ReadingConfig, period: number): Promise<QuizQuestion[]> {
    const own = cfg.questions?.[period];
    if (own?.length) return own;
    const cached = await this.quizzes.findOneBy({ challengeId: c.id, period });
    if (cached) return cached.questions;
    const b = await this.books.findOne({ where: { id: cfg.bookId }, select: { id: true, pages: true } });
    if (!b) throw notFound('book');
    const [first, last] = cfg.plan[period];
    const questions = await writeQuiz(b.pages.slice(first - 1, last), cfg.questionsPerDay, `pages ${first} to ${last} of ${cfg.bookTitle}`);
    // Two people finishing at once: the first saved set wins, so everyone gets the same quiz.
    await this.quizzes.createQueryBuilder().insert().values({ challengeId: c.id, period, questions }).orIgnore().execute();
    return (await this.quizzes.findOneByOrFail({ challengeId: c.id, period })).questions;
  }

  /** Today's questions without answers, once the reading is done. */
  async quiz(userId: string, slug: string) {
    const { c, cfg, row, period, pages } = await this.todayRow(userId, slug);
    const state = this.progressView(row, cfg, pages);
    if (state.quiz === 'locked') throw new AppError('quiz_locked', 'Finish today’s pages and reading time first.', HttpStatus.CONFLICT);
    if (state.quiz !== 'ready') throw new AppError('quiz_done', state.quiz === 'passed' ? 'You’ve already passed today’s quiz.' : 'You’ve used all your tries for today.', HttpStatus.CONFLICT);
    const qs = await this.questionsFor(c, cfg, period);
    return { day: period + 1, passPercent: cfg.passPercent, attemptsLeft: state.attemptsLeft, questions: qs.map((q) => ({ q: q.q, options: q.options })) };
  }

  async submitQuiz(userId: string, slug: string, answers: number[]) {
    const { c, p, cfg, row, period, pages } = await this.todayRow(userId, slug);
    const state = this.progressView(row, cfg, pages);
    if (state.quiz !== 'ready') throw new AppError('quiz_closed', state.quiz === 'locked' ? 'Finish today’s pages and reading time first.' : 'Today’s quiz is closed.', HttpStatus.CONFLICT);
    const qs = await this.questionsFor(c, cfg, period);
    if (answers.length !== qs.length) throw new AppError('invalid_answers', 'Answer every question.');
    const right = qs.filter((q, i) => answers[i] === q.answer).length;
    const score = Math.round((right / qs.length) * 100);
    const passed = score >= cfg.passPercent;
    row.quizAttempts += 1;
    row.bestScore = Math.max(row.bestScore ?? 0, score);
    if (passed) row.passedAt = new Date();
    await this.progress.save(row);
    const last = row.quizAttempts >= cfg.attempts;
    if (passed || last) {
      const saved = await this.proofs.save(
        this.proofs.create({
          userId,
          participantId: p.id,
          challengeId: c.id,
          period,
          kind: 'reading',
          value: score,
          durationSec: row.activeSecs,
          takenAt: new Date(),
          note: `Pages ${pages[0]}–${pages[1]}`,
          payload: { pages, score, attempts: row.quizAttempts, checksPassed: row.checksPassed, checksMissed: row.checksMissed },
          flags: [],
          status: passed ? 'auto_approved' : 'rejected',
          reviewReason: passed ? null : `Quiz score ${score}%, ${cfg.passPercent}% needed`,
        }),
      );
      this.events.emit(Events.ProofSubmitted, { proofId: saved.id, userId, challengeId: c.id } satisfies ProofSubmittedEvent);
    }
    return {
      score,
      right,
      total: qs.length,
      passed,
      attemptsLeft: Math.max(0, cfg.attempts - row.quizAttempts),
      // Correct answers only once the day is decided, so a retry can't just copy them.
      review: passed || last ? qs.map((q, i) => ({ yours: answers[i], answer: q.answer })) : null,
    };
  }
}
