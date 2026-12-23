import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, In, MoreThan, Repository, type EntityManager } from 'typeorm';
import { assertAllowedEmail } from '../../common/email-policy.js';
import { decodeKey, encodeKey, pageLimit, stampSql } from '../../common/cursor.js';
import { AppError, conflict, notFound } from '../../common/errors.js';
import { localDate } from '../challenges/schedule.js';
import { User } from '../users/entities/user.entities.js';
import { Pact, PactCheckIn, PactInviteBlock, PactPartner, PactReaction, type PactRhythm, type PactStatus, type PactTerms } from './entities/pact.entities.js';
import { PactEmailsService } from './pact-emails.service.js';
import { daysLeft, deadlineRange, nextAfter, occurrences, validTimezone } from './pact-schedule.js';
import { PactTokens, tokenHash } from './pact-tokens.js';

export const MAX_ACTIVE = 3;
export const MAX_PARTNERS = 2;
export const MAX_INVITES_A_DAY = 10;
const DAY_MS = 86_400_000;

export interface PactInput {
  goal: string;
  reason?: string;
  rhythm: PactRhythm;
  deadline: string;
}

interface AdminPact {
  id: string;
  goal: string;
  rhythm: PactRhythm;
  status: PactStatus;
  startsOn: string;
  deadline: string;
  nextCheckInAt: Date | null;
  createdAt: Date;
  owner: { name: string; handle: string };
  invited: number;
  partners: number;
  checkIns: number;
  answered: number;
  missed: number;
}

const cleanGoal = (goal: string) => {
  const g = goal.replace(/\s+/g, ' ').trim();
  if (!g) throw new AppError('goal_required', 'Write down your goal first.');
  return g;
};

/** What the owner does with their pacts. Everything here is scoped to the signed-in owner. */
@Injectable()
export class PactsService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @InjectRepository(Pact) private readonly pacts: Repository<Pact>,
    @InjectRepository(PactPartner) private readonly partners: Repository<PactPartner>,
    @InjectRepository(PactCheckIn) private readonly checkIns: Repository<PactCheckIn>,
    @InjectRepository(PactReaction) private readonly reactions: Repository<PactReaction>,
    private readonly emails: PactEmailsService,
    private readonly tokens: PactTokens,
  ) {}

  // ---------- reading ----------

  /** The dates a pact would check in on, for the form. The deadline limits come with it. */
  preview(rhythm: PactRhythm, timezone: string, deadline?: string, now = new Date()) {
    this.assertTimezone(timezone);
    const range = deadlineRange(rhythm, timezone, now);
    const ok = deadline && deadline >= range.min && deadline <= range.max;
    const dates = ok ? occurrences({ startsOn: localDate(now, timezone), rhythm, timezone, deadline }) : [];
    return { minDeadline: range.min, maxDeadline: range.max, dates: dates.map((o) => ({ at: o.dueAt.toISOString(), isFinal: o.isFinal })) };
  }

  async list(ownerId: string) {
    const rows = await this.pacts.find({ where: { ownerId }, order: { createdAt: 'DESC' }, take: 200 });
    if (!rows.length) return [];
    const ids = rows.map((p) => p.id);
    const [partners, checkIns] = await Promise.all([this.partners.findBy({ pactId: In(ids) }), this.checkIns.find({ where: { pactId: In(ids) }, order: { dueAt: 'DESC' } })]);
    return rows.map((p) => {
      const mine = checkIns.filter((c) => c.pactId === p.id);
      return {
        ...this.base(p, mine),
        answered: mine.filter((c) => c.status === 'answered').length,
        partnerCount: partners.filter((x) => x.pactId === p.id && x.status === 'accepted').length,
        checkIns: mine.map((c) => this.checkInView(c)),
        /** Check-ins still to be sent. None while paused or finished. */
        upcoming: p.status === 'active' && p.nextCheckInAt ? occurrences(p).filter((o) => o.dueAt >= p.nextCheckInAt!).length : 0,
      };
    });
  }

  async get(ownerId: string, id: string) {
    const p = await this.own(this.db.manager, ownerId, id);
    const [partners, checkIns] = await Promise.all([this.partners.find({ where: { pactId: id }, order: { invitedAt: 'ASC' } }), this.checkIns.find({ where: { pactId: id }, order: { dueAt: 'DESC' } })]);
    const reactions = checkIns.length ? await this.reactions.find({ where: { checkInId: In(checkIns.map((c) => c.id)) }, order: { createdAt: 'ASC' } }) : [];
    const who = new Map(partners.map((x) => [x.id, x.name ?? x.email]));
    return {
      ...this.base(p, checkIns),
      reason: p.reason,
      showOnProfile: p.showOnProfile,
      canEdit: this.editable(p, checkIns),
      partners: partners.map((x) => ({ id: x.id, email: x.email, name: x.name, status: x.status, invitedAt: x.invitedAt.toISOString() })),
      checkIns: checkIns.map((c) => ({
        ...this.checkInView(c),
        answeredAt: c.answeredAt?.toISOString() ?? null,
        reactions: reactions.filter((r) => r.checkInId === c.id).map((r) => ({ type: r.type, name: who.get(r.partnerId) ?? '' })),
      })),
    };
  }

  private checkInView(c: PactCheckIn) {
    return { id: c.id, dueAt: c.dueAt.toISOString(), isFinal: c.isFinal, status: c.status, answer: c.answer, note: c.note, isLate: c.isLate };
  }

  private base(p: Pact, newestFirst: PactCheckIn[]) {
    const newest = newestFirst[0];
    const open = newest && newest.status !== 'answered' && (p.status === 'active' || p.status === 'paused');
    return {
      id: p.id,
      goal: p.goal,
      rhythm: p.rhythm,
      timezone: p.timezone,
      startsOn: p.startsOn,
      deadline: p.deadline,
      daysLeft: daysLeft(p),
      status: p.status,
      result: newestFirst.find((c) => c.isFinal)?.answer ?? null,
      nextCheckInAt: p.nextCheckInAt?.toISOString() ?? null,
      /** Opens the same answer page as the email's link. Only the owner ever gets it. */
      answerToken: open ? this.tokens.checkIn(newest.id) : null,
    };
  }

  // ---------- creating and changing ----------

  async create(ownerId: string, input: PactInput & { timezone: string; partners?: string[] }, now = new Date()) {
    const goal = cleanGoal(input.goal);
    this.assertTimezone(input.timezone);
    this.assertDeadline(input, input.timezone, now);
    const emails = [...new Set((input.partners ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean))];
    if (emails.length > MAX_PARTNERS) throw this.full();
    const id = await this.db.transaction(async (m) => {
      const owner = await this.lockOwner(m, ownerId);
      if ((await m.countBy(Pact, { ownerId, status: 'active' })) >= MAX_ACTIVE) throw this.tooMany();
      const draft = { startsOn: localDate(now, input.timezone), deadline: input.deadline, rhythm: input.rhythm, timezone: input.timezone };
      const pact = await m.save(m.create(Pact, { ...draft, ownerId, goal, reason: input.reason?.trim() || null, nextCheckInAt: nextAfter(draft, now)!.dueAt }));
      for (const email of emails) await this.invite(m, pact, owner, email, now);
      return pact.id;
    });
    this.emails.kick(id);
    return this.get(ownerId, id);
  }

  async update(ownerId: string, id: string, input: Partial<PactInput>, now = new Date()) {
    await this.db.transaction(async (m) => {
      const p = await this.own(m, ownerId, id, true);
      const checkIns = await m.find(PactCheckIn, { where: { pactId: id }, order: { dueAt: 'DESC' } });
      if (!this.editable(p, checkIns, now)) throw conflict('pact_closed', 'This pact can’t be changed any more.');
      const before: PactTerms = { goal: p.goal, rhythm: p.rhythm, deadline: p.deadline };
      const after: PactTerms = { goal: input.goal === undefined ? p.goal : cleanGoal(input.goal), rhythm: input.rhythm ?? p.rhythm, deadline: input.deadline ?? p.deadline };
      const moved = after.rhythm !== before.rhythm || after.deadline !== before.deadline;
      if (moved) this.assertDeadline(after, p.timezone, now);
      Object.assign(p, after);
      if (input.reason !== undefined) p.reason = input.reason.trim() || null;
      if (moved && p.status === 'active') {
        const last = checkIns[0]?.dueAt;
        p.nextCheckInAt = nextAfter(p, last && last > now ? last : now)?.dueAt ?? null;
      }
      await m.save(p);
      // The reason is private, so changing only that tells nobody.
      if (moved || after.goal !== before.goal) await this.emails.queuePartners(m, id, 'changed', `changed:${randomUUID()}`, now, { data: { before, after } });
    });
    this.emails.kick(id);
    return this.get(ownerId, id);
  }

  async setShowOnProfile(ownerId: string, id: string, show: boolean) {
    const p = await this.own(this.db.manager, ownerId, id);
    await this.pacts.update({ id: p.id }, { showOnProfile: show });
    return { showOnProfile: show };
  }

  async cancel(ownerId: string, id: string, now = new Date()) {
    await this.db.transaction(async (m) => {
      const p = await this.own(m, ownerId, id, true);
      if (p.status !== 'active' && p.status !== 'paused') throw conflict('pact_closed', 'This pact has already finished.');
      await m.update(Pact, { id }, { status: 'cancelled', nextCheckInAt: null, finishedAt: now });
    });
    return this.get(ownerId, id);
  }

  async resume(ownerId: string, id: string, now = new Date()) {
    await this.db.transaction(async (m) => {
      await this.lockOwner(m, ownerId);
      const p = await this.own(m, ownerId, id, true);
      if (p.status !== 'paused') throw conflict('not_paused', 'This pact isn’t paused.');
      if ((await m.countBy(Pact, { ownerId, status: 'active' })) >= MAX_ACTIVE) throw this.tooMany();
      const next = nextAfter(p, now);
      if (!next) throw conflict('deadline_passed', 'The deadline has passed, so this pact can’t be resumed. Start a new one instead.');
      await m.update(Pact, { id }, { status: 'active', resumedAt: now, nextCheckInAt: next.dueAt });
    });
    return this.get(ownerId, id);
  }

  // ---------- partners ----------

  async addPartner(ownerId: string, id: string, email: string, now = new Date()) {
    await this.db.transaction(async (m) => {
      const owner = await this.lockOwner(m, ownerId);
      const p = await this.own(m, ownerId, id, true);
      if (p.status !== 'active' && p.status !== 'paused') throw conflict('pact_closed', 'This pact has finished, so it can’t take new partners.');
      await this.invite(m, p, owner, email.trim().toLowerCase(), now);
    });
    this.emails.kick(id);
    return this.get(ownerId, id);
  }

  async removePartner(ownerId: string, id: string, partnerId: string) {
    await this.own(this.db.manager, ownerId, id);
    const r = await this.partners.update({ id: partnerId, pactId: id, status: In(['invited', 'accepted']) }, { status: 'removed' });
    if (!r.affected) throw notFound('partner');
    return this.get(ownerId, id);
  }

  /** Call with the owner locked, so the limits hold when requests arrive together. */
  private async invite(m: EntityManager, pact: Pact, owner: User, email: string, now: Date) {
    if (email === owner.email) throw new AppError('own_email', 'That’s your own email. Invite someone else to keep you accountable.');
    assertAllowedEmail(email);
    const all = await m.findBy(PactPartner, { pactId: pact.id });
    const before = all.filter((x) => x.email === email);
    if (before.some((x) => x.status === 'invited' || x.status === 'accepted')) throw conflict('already_invited', 'You’ve already invited that person to this pact.');
    // They said no or walked away. Asking again would be nagging.
    if (before.some((x) => x.status === 'declined' || x.status === 'left')) throw conflict('already_declined', 'That person has already declined or left this pact.');
    if (all.filter((x) => x.status === 'invited' || x.status === 'accepted').length >= MAX_PARTNERS) throw this.full();
    if (await m.existsBy(PactInviteBlock, { email })) throw new AppError('invite_blocked', 'We can’t send an invite to that address. Try someone else.');
    const today = await m.count(PactPartner, { where: { pact: { ownerId: owner.id }, invitedAt: MoreThan(new Date(now.getTime() - DAY_MS)) } });
    if (today >= MAX_INVITES_A_DAY) throw new AppError('invite_limit', `You can invite ${MAX_INVITES_A_DAY} partners a day. Try again tomorrow.`, HttpStatus.TOO_MANY_REQUESTS);
    const id = randomUUID();
    await m.insert(PactPartner, { id, pactId: pact.id, email, tokenHash: tokenHash(this.tokens.partner(id)), invitedAt: now });
    await this.emails.queue(m, [{ pactId: pact.id, type: 'invite', recipient: email, key: `invite:${id}`, data: { partnerId: id } }], now);
  }

  // ---------- admin ----------

  /**
   * Every pact, newest first, for admins. Goals are shown because they're what gets moderated; notes,
   * the owner's private reason and partners' addresses stay out.
   */
  async adminList(opts: { status?: PactStatus; q?: string; cursor?: string; limit?: unknown } = {}) {
    const limit = pageLimit(opts.limit);
    const c = decodeKey(opts.cursor);
    const params: unknown[] = [limit + 1];
    const where: string[] = [];
    const param = (v: unknown) => `$${params.push(v)}`;
    if (opts.status) where.push(`p.status = ${param(opts.status)}`);
    const q = opts.q?.replace(/[%_\\]/g, '').trim();
    if (q) {
      const term = param(`%${q}%`);
      where.push(`(p.goal ILIKE ${term} OR u.name ILIKE ${term} OR u.handle ILIKE ${term})`);
    }
    if (c) where.push(`(p.created_at, p.id) < (${param(c.value)}::timestamptz, ${param(c.id)}::uuid)`);
    const all = await this.db.query<(AdminPact & { stamp: string })[]>(
      `SELECT p.id, p.goal, p.rhythm, p.status, p.starts_on::text AS "startsOn", p.deadline::text AS "deadline", p.next_check_in_at AS "nextCheckInAt", p.created_at AS "createdAt",
              json_build_object('name', u.name, 'handle', u.handle) AS owner, ${stampSql('p.created_at')} AS stamp,
              (SELECT count(*)::int FROM pact_partners x WHERE x.pact_id = p.id) AS invited,
              (SELECT count(*)::int FROM pact_partners x WHERE x.pact_id = p.id AND x.status = 'accepted') AS partners,
              (SELECT count(*)::int FROM pact_check_ins k WHERE k.pact_id = p.id) AS "checkIns",
              (SELECT count(*)::int FROM pact_check_ins k WHERE k.pact_id = p.id AND k.status = 'answered') AS answered,
              (SELECT count(*)::int FROM pact_check_ins k WHERE k.pact_id = p.id AND k.status = 'missed') AS missed
         FROM pacts p JOIN users u ON u.id = p.owner_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY p.created_at DESC, p.id DESC LIMIT $1`,
      params,
    );
    const rows = all.slice(0, limit);
    const tail = all.length > limit ? rows[rows.length - 1] : undefined;
    return { items: rows.map(({ stamp: _, ...r }) => r), next: tail ? encodeKey(tail.stamp, tail.id) : null };
  }

  /** How many pacts stand where. */
  async adminCounts() {
    const rows = await this.db.query<{ status: PactStatus; n: number }[]>(`SELECT status, count(*)::int AS n FROM pacts GROUP BY status`);
    const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    return { total: rows.reduce((n, r) => n + r.n, 0), active: by.active ?? 0, paused: by.paused ?? 0, completed: by.completed ?? 0, ended: by.ended ?? 0, cancelled: by.cancelled ?? 0 };
  }

  // ---------- profile, closing an account, data export ----------

  /** Completed pacts the owner chose to show. Self-reported, so they never touch the commitment score. */
  async forProfile(ownerId: string) {
    const rows = await this.pacts.find({ where: { ownerId, status: 'completed', showOnProfile: true }, order: { finishedAt: 'DESC' }, take: 50 });
    return rows.map((p) => ({ id: p.id, goal: p.goal, completedAt: p.finishedAt?.toISOString() ?? null }));
  }

  /** The account is closing: its pacts go, and its name and address come off other people's. */
  async forget(userId: string, email: string | null) {
    await this.db.transaction(async (m) => {
      await m.delete(Pact, { ownerId: userId });
      const places = await m.find(PactPartner, { where: [{ userId }, ...(email ? [{ email }] : [])] });
      for (const x of places) {
        const anon = `removed-${x.id}`;
        await m.query(`UPDATE pact_emails SET recipient = $1 WHERE pact_id = $2 AND recipient = $3`, [anon, x.pactId, x.email]);
        await m.update(PactPartner, { id: x.id }, { email: anon, name: null, userId: null, status: x.status === 'invited' || x.status === 'accepted' ? 'left' : x.status });
      }
    });
  }

  /** For "Download my data": the person's own words and dates. Partners appear only as a count. */
  async forExport(userId: string) {
    const [pacts, places] = await Promise.all([this.pacts.find({ where: { ownerId: userId }, order: { createdAt: 'ASC' } }), this.partners.find({ where: { userId }, order: { invitedAt: 'ASC' } })]);
    const ids = pacts.map((p) => p.id);
    const [checkIns, partners] = ids.length ? await Promise.all([this.checkIns.find({ where: { pactId: In(ids) }, order: { dueAt: 'ASC' } }), this.partners.findBy({ pactId: In(ids), status: 'accepted' })]) : [[], []];
    return {
      pacts: pacts.map((p) => ({
        id: p.id,
        goal: p.goal,
        reason: p.reason,
        rhythm: p.rhythm,
        timezone: p.timezone,
        startsOn: p.startsOn,
        deadline: p.deadline,
        status: p.status,
        shownOnProfile: p.showOnProfile,
        createdAt: p.createdAt.toISOString(),
        finishedAt: p.finishedAt?.toISOString() ?? null,
        partners: partners.filter((x) => x.pactId === p.id).length,
        checkIns: checkIns
          .filter((c) => c.pactId === p.id)
          .map((c) => ({ dueAt: c.dueAt.toISOString(), final: c.isFinal, status: c.status, answer: c.answer, note: c.note, late: c.isLate, answeredAt: c.answeredAt?.toISOString() ?? null })),
      })),
      pactPartnerships: places.map((x) => ({ name: x.name, email: x.email, status: x.status, invitedAt: x.invitedAt.toISOString(), respondedAt: x.respondedAt?.toISOString() ?? null })),
    };
  }

  // ---------- checks ----------

  private async own(m: EntityManager, ownerId: string, id: string, lock = false) {
    const p = await m.findOne(Pact, { where: { id, ownerId }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (!p) throw notFound('pact');
    return p;
  }

  /** Locks the owner's row so limits hold under simultaneous requests, and checks they can use pacts. */
  private async lockOwner(m: EntityManager, ownerId: string) {
    const u = await m.findOneOrFail(User, { where: { id: ownerId }, lock: { mode: 'pessimistic_write' } });
    if (u.status !== 'active') throw new AppError('account_restricted', 'Your account is under review, so you can’t do this right now.', HttpStatus.FORBIDDEN);
    if (!u.email || !u.emailVerifiedAt) throw new AppError('email_unverified', 'Confirm your email first. Check-ins are sent there.', HttpStatus.FORBIDDEN);
    return u;
  }

  private editable(p: Pact, checkIns: PactCheckIn[], now = new Date()) {
    return (p.status === 'active' || p.status === 'paused') && !checkIns.some((c) => c.isFinal) && nextAfter(p, now) !== null;
  }

  private assertTimezone(timezone: string) {
    if (!validTimezone(timezone)) throw new AppError('invalid_timezone', 'We don’t recognise that timezone.');
  }

  private assertDeadline(p: Pick<PactInput, 'rhythm' | 'deadline'>, timezone: string, now: Date) {
    const { min, max } = deadlineRange(p.rhythm, timezone, now);
    if (p.deadline < min) throw new AppError('deadline_too_soon', 'Pick a later deadline: at least a week away, with room for one full check-in period.', HttpStatus.BAD_REQUEST, { min });
    if (p.deadline > max) throw new AppError('deadline_too_far', 'Pick a deadline within the next five years.', HttpStatus.BAD_REQUEST, { max });
  }

  private tooMany() {
    return conflict('too_many_pacts', `You can have ${MAX_ACTIVE} active pacts at a time. Finish or cancel one first.`);
  }

  private full() {
    return conflict('partners_full', `A pact can have up to ${MAX_PARTNERS} partners.`);
  }
}
