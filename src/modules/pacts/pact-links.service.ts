import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository, type EntityManager } from 'typeorm';
import { AppError, conflict } from '../../common/errors.js';
import { User } from '../users/entities/user.entities.js';
import { Pact, PactCheckIn, PactInviteBlock, PactPartner, PactReaction, type PactAnswer, type PactReactionType } from './entities/pact.entities.js';
import { PactEmailsService } from './pact-emails.service.js';
import { daysLeft } from './pact-schedule.js';
import { tokenHash } from './pact-tokens.js';

export const INVITE_DAYS = 14;
const DAY_MS = 86_400_000;

const linkClosed = (message = 'This link doesn’t work any more.') => new AppError('link_closed', message, HttpStatus.GONE);
const inviteExpired = (p: PactPartner, now: Date) => p.status === 'expired' || (p.status === 'invited' && p.invitedAt.getTime() + INVITE_DAYS * DAY_MS <= now.getTime());

/** Ends or completes a pact and queues the summary. The caller holds the pact's lock. */
export async function finishPact(m: EntityManager, emails: PactEmailsService, pact: Pact, status: 'completed' | 'ended', now: Date, tellPartners = true) {
  await m.update(Pact, { id: pact.id }, { status, nextCheckInAt: null, finishedAt: now });
  const owner = await m.findOneByOrFail(User, { id: pact.ownerId });
  if (owner.email) await emails.queue(m, [{ pactId: pact.id, type: 'summary', recipient: owner.email, key: `summary:${pact.id}:owner` }], now);
  if (tellPartners) await emails.queuePartners(m, pact.id, 'summary', `summary:${pact.id}`, now);
}

/**
 * The pages people reach from an email, with no sign-in. Reading never changes anything, because
 * email scanners open links by themselves; only the POST behind each button does.
 */
@Injectable()
export class PactLinksService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @InjectRepository(Pact) private readonly pacts: Repository<Pact>,
    @InjectRepository(PactPartner) private readonly partners: Repository<PactPartner>,
    @InjectRepository(PactCheckIn) private readonly checkIns: Repository<PactCheckIn>,
    @InjectRepository(PactReaction) private readonly reactions: Repository<PactReaction>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly emails: PactEmailsService,
  ) {}

  // ---------- answering a check-in ----------

  /** The check-in behind a link, while it still counts: until the next one is sent or the pact finishes. */
  private async openCheckIn(m: EntityManager, token: string, lock = false) {
    const hash = tokenHash(token);
    let c = await m.findOneBy(PactCheckIn, { tokenHash: hash });
    if (!c) throw linkClosed();
    const pact = await m.findOneOrFail(Pact, { where: { id: c.pactId }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    // Read again now that nothing else can change it.
    if (lock) c = await m.findOneByOrFail(PactCheckIn, { tokenHash: hash });
    const newest = await m.findOneOrFail(PactCheckIn, { where: { pactId: pact.id }, order: { dueAt: 'DESC' } });
    const answeredFinal = c.isFinal && c.status === 'answered';
    if (newest.id !== c.id || (pact.status !== 'active' && pact.status !== 'paused' && !answeredFinal)) throw linkClosed('This check-in has closed. Use the link in your newest check-in email.');
    return { c, pact };
  }

  async checkIn(token: string) {
    const { c, pact } = await this.openCheckIn(this.db.manager, token);
    const partners = await this.partners.countBy({ pactId: pact.id, status: 'accepted' });
    return { goal: pact.goal, deadline: pact.deadline, daysLeft: daysLeft(pact), dueAt: c.dueAt.toISOString(), isFinal: c.isFinal, status: c.status, answer: c.answer, note: c.note, pactStatus: pact.status, partners };
  }

  async answer(token: string, answer: PactAnswer, note?: string, now = new Date()) {
    const pact = await this.db.transaction(async (m) => {
      const { c, pact } = await this.openCheckIn(m, token, true);
      if (c.status === 'answered') throw conflict('already_answered', 'You’ve already answered this check-in.');
      await m.update(PactCheckIn, { id: c.id }, { status: 'answered', answer, note: note?.trim() || null, answeredAt: now, isLate: c.status === 'missed' });
      // The summary carries the final answer, so partners don't get two emails at once.
      if (c.isFinal) await finishPact(m, this.emails, pact, answer === 'yes' ? 'completed' : 'ended', now);
      else if (pact.status === 'active') await this.emails.queuePartners(m, pact.id, 'update', `update:${c.id}`, now, { checkInId: c.id });
      return pact;
    });
    this.emails.kick(pact.id);
    return this.checkIn(token);
  }

  // ---------- partners ----------

  private async partnerBy(token: string) {
    const p = await this.partners.findOneBy({ tokenHash: tokenHash(token) });
    if (!p || p.status === 'left' || p.status === 'removed') throw linkClosed();
    return p;
  }

  async partner(token: string, now = new Date()) {
    const p = await this.partnerBy(token);
    const pact = await this.pacts.findOneByOrFail({ id: p.pactId });
    const owner = await this.users.findOneByOrFail({ id: pact.ownerId });
    const over = pact.status !== 'active' && pact.status !== 'paused';
    const status = inviteExpired(p, now) || (p.status === 'invited' && over) ? 'expired' : p.status;
    // Someone who can't join any more doesn't need to see the goal.
    if (status === 'expired' || status === 'declined') return { status, ownerName: owner.name };
    const about = { status, ownerName: owner.name, goal: pact.goal, deadline: pact.deadline, rhythm: pact.rhythm, daysLeft: daysLeft(pact, now), pactStatus: pact.status };
    if (status === 'invited') return about;

    const since = p.respondedAt!;
    const all = await this.checkIns.find({ where: { pactId: pact.id, status: In(['answered', 'missed']) }, order: { dueAt: 'DESC' } });
    const seen = all.filter((c) => (c.answeredAt ?? c.missedAt)! >= since);
    const mine = seen.length ? await this.reactions.findBy({ partnerId: p.id, checkInId: In(seen.map((c) => c.id)) }) : [];
    return {
      ...about,
      name: p.name,
      result: seen.find((c) => c.isFinal)?.answer ?? null,
      checkIns: seen.map((c) => ({
        id: c.id,
        dueAt: c.dueAt.toISOString(),
        isFinal: c.isFinal,
        status: c.status,
        answer: c.answer,
        note: c.note,
        isLate: c.isLate,
        reaction: mine.find((r) => r.checkInId === c.id)?.type ?? null,
      })),
    };
  }

  async accept(token: string, name: string, now = new Date()) {
    const p = await this.partnerBy(token);
    if (p.status !== 'accepted') {
      if (p.status === 'declined') throw conflict('already_declined', 'You’ve already declined this invite.');
      const pact = await this.pacts.findOneByOrFail({ id: p.pactId });
      if (inviteExpired(p, now) || (pact.status !== 'active' && pact.status !== 'paused')) throw linkClosed('This invite has expired.');
      const account = await this.users.findOneBy({ email: p.email, emailVerifiedAt: Not(IsNull()) });
      const r = await this.partners.update({ id: p.id, status: 'invited' }, { status: 'accepted', name: name.replace(/\s+/g, ' ').trim(), respondedAt: now, userId: account?.id ?? null });
      if (!r.affected) throw linkClosed();
    }
    return this.partner(token, now);
  }

  async decline(token: string, now = new Date()) {
    const p = await this.partnerBy(token);
    if (p.status === 'accepted') throw conflict('already_accepted', 'You’ve already accepted. You can leave the pact instead.');
    await this.partners.update({ id: p.id, status: 'invited' }, { status: 'declined', respondedAt: now });
    return this.partner(token, now);
  }

  async leave(token: string) {
    const p = await this.partnerBy(token);
    const r = await this.partners.update({ id: p.id, status: 'accepted' }, { status: 'left' });
    if (!r.affected) throw conflict('not_partner', 'You’re not a partner on this pact.');
  }

  /** Turns down this invite and stops every future one to the same address. */
  async block(token: string, now = new Date()) {
    const p = await this.partnerBy(token);
    if (p.status === 'accepted') throw conflict('already_accepted', 'You’ve already accepted. You can leave the pact instead.');
    await this.db.transaction(async (m) => {
      await m.createQueryBuilder().insert().into(PactInviteBlock).values({ email: p.email }).orIgnore().execute();
      await m.update(PactPartner, { email: p.email, status: 'invited' }, { status: 'declined', respondedAt: now });
    });
  }

  async react(token: string, checkInId: string, type: PactReactionType, now = new Date()) {
    const p = await this.partnerBy(token);
    if (p.status !== 'accepted') throw linkClosed();
    await this.db.transaction(async (m) => {
      const c = await m.findOneBy(PactCheckIn, { id: checkInId, pactId: p.pactId });
      const at = c?.answeredAt ?? c?.missedAt;
      if (!c || !at || at < p.respondedAt!) throw new AppError('not_found', 'We couldn’t find that check-in.', HttpStatus.NOT_FOUND);
      const pact = await m.findOneByOrFail(Pact, { id: p.pactId });
      if (pact.status === 'cancelled') throw conflict('pact_closed', 'This pact was cancelled.');
      const r = await m.createQueryBuilder().insert().into(PactReaction).values({ checkInId, partnerId: p.id, type }).orIgnore().returning('id').execute();
      const id = (r.raw as { id: string }[])[0]?.id;
      if (!id) throw conflict('already_reacted', 'You’ve already reacted to this check-in.');
      const owner = await m.findOneByOrFail(User, { id: pact.ownerId });
      if (owner.email) await this.emails.queue(m, [{ pactId: pact.id, type: 'reaction', recipient: owner.email, key: `reaction:${id}`, checkInId, data: { partnerId: p.id, reactionId: id } }], now);
    });
    this.emails.kick(p.pactId);
    return this.partner(token, now);
  }
}
