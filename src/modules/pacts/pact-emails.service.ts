import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, Not, Repository, type EntityManager } from 'typeorm';
import { inBatches } from '../../common/batch.js';
import { errMsg } from '../../common/errors.js';
import { plural } from '../../common/plural.js';
import { MailService, type MailAction, type MailOptions } from '../notifications/mail.service.js';
import { User } from '../users/entities/user.entities.js';
import { Pact, PactCheckIn, PactEmail, PactInviteBlock, PactPartner, PactReaction, type PactAnswer, type PactEmailData, type PactEmailType, type PactRhythm, type PactTerms } from './entities/pact.entities.js';
import { daysLeft } from './pact-schedule.js';
import { PactTokens } from './pact-tokens.js';

const MAX_ATTEMPTS = 20;
/** An attempt that never reported back (the server stopped mid-send). */
const STUCK_MS = 10 * 60_000;

const ANSWER: Record<PactAnswer, string> = { yes: 'Yes', partly: 'Partly', no: 'No' };
const RHYTHM: Record<PactRhythm, string> = { weekly: 'every week', biweekly: 'every two weeks', monthly: 'every month' };
const longDate = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const terms = (t: PactTerms) => `“${t.goal}” by ${longDate(t.deadline)}, with check-ins ${RHYTHM[t.rhythm]}`;

export interface QueueInput {
  pactId: string;
  type: PactEmailType;
  recipient: string;
  /** Same key → sent once, whatever runs twice. */
  key: string;
  checkInId?: string;
  data?: PactEmailData;
}

interface Rendered {
  subject: string;
  text: string;
  actions?: MailAction[];
  footer: NonNullable<MailOptions['footer']>;
}

/** Writes, sends and retries every Goal Pact email. The copy is fixed (no AI). */
@Injectable()
export class PactEmailsService {
  private readonly log = new Logger('PactEmails');

  constructor(
    @InjectRepository(PactEmail) private readonly emails: Repository<PactEmail>,
    @InjectRepository(Pact) private readonly pacts: Repository<Pact>,
    @InjectRepository(PactPartner) private readonly partners: Repository<PactPartner>,
    @InjectRepository(PactCheckIn) private readonly checkIns: Repository<PactCheckIn>,
    @InjectRepository(PactReaction) private readonly reactions: Repository<PactReaction>,
    @InjectRepository(PactInviteBlock) private readonly blocks: Repository<PactInviteBlock>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly mail: MailService,
    private readonly tokens: PactTokens,
  ) {}

  /** Records an email inside the caller's transaction, so it exists only if the change it announces does. */
  async queue(m: EntityManager, items: QueueInput[], now = new Date()) {
    if (!items.length) return;
    await m
      .createQueryBuilder()
      .insert()
      .into(PactEmail)
      .values(items.map((i) => ({ pactId: i.pactId, type: i.type, recipient: i.recipient, uniqueKey: i.key, checkInId: i.checkInId ?? null, data: i.data ?? {}, nextAttemptAt: now })))
      .orIgnore()
      .execute();
  }

  /** The same email to every accepted partner of a pact. */
  async queuePartners(m: EntityManager, pactId: string, type: PactEmailType, key: string, now: Date, extra: Pick<QueueInput, 'checkInId' | 'data'> = {}) {
    const accepted = await m.findBy(PactPartner, { pactId, status: 'accepted' });
    await this.queue(
      m,
      accepted.map((p) => ({ pactId, type, recipient: p.email, key: `${key}:${p.id}`, checkInId: extra.checkInId, data: { ...extra.data, partnerId: p.id } })),
      now,
    );
  }

  /** Sends a pact's waiting emails now instead of at the next job run. Doesn't hold up the request. */
  kick(pactId: string) {
    void this.flush(new Date(), pactId).catch((e) => this.log.error(`Sending failed: ${errMsg(e)}`));
  }

  async flush(now = new Date(), pactId?: string) {
    const only = pactId ? { pactId } : {};
    // Whether these went out isn't known. Count them as sent: a second copy is worse than a lost one,
    // and an unanswered check-in still gets its reminder.
    const stuck = await this.emails.find({ where: { ...only, status: 'sending', nextAttemptAt: LessThanOrEqual(new Date(now.getTime() - STUCK_MS)) }, take: 200 });
    for (const e of stuck) await this.emails.update({ id: e.id, status: 'sending' }, { status: 'sent', sentAt: e.nextAttemptAt });
    const due = await this.emails.find({ where: { ...only, status: 'queued', nextAttemptAt: LessThanOrEqual(now) }, order: { nextAttemptAt: 'ASC' }, take: 200 });
    await inBatches(due, 5, 0, (e) => this.deliver(e, now));
  }

  private async deliver(e: PactEmail, now: Date) {
    // Only one worker gets to send it.
    const claimed = await this.emails.update({ id: e.id, status: 'queued' }, { status: 'sending', attempts: e.attempts + 1, nextAttemptAt: now });
    if (!claimed.affected) return;
    let result: Awaited<ReturnType<MailService['send']>> = 'failed';
    try {
      const r = await this.render(e, now);
      if (!r) {
        await this.emails.update({ id: e.id }, { status: 'skipped' });
        return;
      }
      result = await this.mail.send(e.recipient, r.subject, r.text, r.actions, { footer: r.footer });
    } catch (err) {
      this.log.error(`Pact email ${e.id} (${e.type}) failed: ${errMsg(err)}`);
    }
    if (result !== 'failed') {
      await this.emails.update({ id: e.id }, { status: 'sent', sentAt: now });
      return;
    }
    const attempts = e.attempts + 1;
    const waitMinutes = Math.min(2 ** attempts, 180);
    await this.emails.update({ id: e.id }, { status: attempts >= MAX_ATTEMPTS ? 'failed' : 'queued', nextAttemptAt: new Date(now.getTime() + waitMinutes * 60_000) });
  }

  // ---------- links ----------

  private partnerLink(partnerId: string, query = '') {
    return `/pact/partner?token=${this.tokens.partner(partnerId)}${query}`;
  }

  /** Each button only opens the page with that answer picked. Submitting there is what saves it. */
  private answerActions(checkInId: string): MailAction[] {
    const base = `/pact/check-in?token=${this.tokens.checkIn(checkInId)}`;
    return (['yes', 'partly', 'no'] as const).map((a) => ({ label: ANSWER[a], href: `${base}&answer=${a}` }));
  }

  private reactActions(partnerId: string, checkInId: string): MailAction[] {
    return [
      { label: 'Cheer', href: this.partnerLink(partnerId, `&checkIn=${checkInId}&do=cheer`) },
      { label: 'Nudge', href: this.partnerLink(partnerId, `&checkIn=${checkInId}&do=nudge`) },
    ];
  }

  // ---------- copy ----------

  /** The email as it should read now, or null when it's no longer worth sending. */
  private async render(e: PactEmail, now: Date): Promise<Rendered | null> {
    const pact = await this.pacts.findOneBy({ id: e.pactId });
    if (!pact || pact.status === 'cancelled') return null;
    const owner = await this.users.findOneBy({ id: pact.ownerId });
    if (!owner || owner.status === 'suspended' || owner.status === 'closed') return null;
    const checkIn = e.checkInId ? await this.checkIns.findOneBy({ id: e.checkInId }) : null;
    const partner = e.data.partnerId ? await this.partners.findOneBy({ id: e.data.partnerId }) : null;
    const goal = `“${pact.goal}”`;
    const deadline = longDate(pact.deadline);
    const left = daysLeft(pact, now);
    const ownerFooter = { text: 'You get these because you made a Goal Pact on Stake-Sync.', links: [{ label: 'Change or cancel it', href: `/pacts/${pact.id}` }] };

    if (e.type === 'invite') {
      if (partner?.status !== 'invited' || (await this.blocks.existsBy({ email: partner.email }))) return null;
      return {
        subject: `${owner.name} wants you to keep them accountable`,
        text: `${owner.name} set a goal: ${goal} by ${deadline}. Will you be their accountability partner?\n\nYou’ll get an email when they check in or miss a check-in. You don’t need an account.`,
        actions: [{ label: 'See the invite', href: this.partnerLink(partner.id) }],
        footer: { text: 'This invite expires in 14 days. Don’t want invites like this?', links: [{ label: 'Block future invites', href: this.partnerLink(partner.id, '&do=block') }] },
      };
    }

    // Everything else a partner gets needs them to still be on the pact.
    if (e.data.partnerId && e.type !== 'reaction' && partner?.status !== 'accepted') return null;
    const partnerFooter = partner
      ? { text: `You get these because you’re ${owner.name}’s accountability partner.`, links: [{ label: 'Leave this pact', href: this.partnerLink(partner.id, '&do=leave') }] }
      : ownerFooter;

    switch (e.type) {
      case 'check_in':
        if (checkIn?.status !== 'waiting' || pact.status !== 'active') return null;
        return {
          subject: 'How’s your goal going?',
          text: `You said you’d ${goal}. Did you keep to it since your last check-in?`,
          actions: this.answerActions(checkIn.id),
          footer: ownerFooter,
        };
      case 'final': {
        if (checkIn?.status !== 'waiting' || pact.status !== 'active') return null;
        const past = await this.checkIns.find({ where: { pactId: pact.id, id: Not(checkIn.id), status: In(['answered', 'missed']) }, order: { dueAt: 'ASC' } });
        const history = past.map((c) => `${this.day(c.dueAt, pact)}: ${c.answer ? ANSWER[c.answer] : 'Missed'}`).join('\n');
        return {
          subject: 'Today’s the day. Did you do it?',
          text: `Your goal: ${goal} by ${deadline}.${history ? `\n\nYour check-ins so far:\n${history}` : ''}`,
          actions: this.answerActions(checkIn.id),
          footer: ownerFooter,
        };
      }
      case 'reminder': {
        if (checkIn?.status !== 'waiting' || pact.status !== 'active') return null;
        const watched = await this.partners.existsBy({ pactId: pact.id, status: 'accepted' });
        return {
          subject: 'Still waiting on your check-in',
          text: `It takes a few seconds.${watched ? ' If you don’t answer by tomorrow, we’ll let your partners know.' : ''}\n\nYour goal: ${goal}.`,
          actions: this.answerActions(checkIn.id),
          footer: ownerFooter,
        };
      }
      case 'update':
        if (!partner || !checkIn?.answer) return null;
        return {
          subject: `${owner.name} checked in: ${ANSWER[checkIn.answer]}`,
          text: `Their goal: ${goal}.${checkIn.note ? `\n\nTheir note:\n${checkIn.note}` : ''}`,
          actions: this.reactActions(partner.id, checkIn.id),
          footer: partnerFooter,
        };
      case 'missed':
        // Answered late before this went out: the update email tells them instead.
        if (!partner || checkIn?.status !== 'missed') return null;
        return {
          subject: `${owner.name} missed a check-in`,
          text: `A quick message from you could help them get back on track.\n\nTheir goal: ${goal}.`,
          actions: this.reactActions(partner.id, checkIn.id),
          footer: partnerFooter,
        };
      case 'reaction': {
        const reaction = e.data.reactionId ? await this.reactions.findOneBy({ id: e.data.reactionId }) : null;
        if (!reaction || !partner) return null;
        return {
          subject: `${partner.name ?? partner.email} sent you a ${reaction.type}`,
          text: `Your goal: ${goal}.\n\n${left ? `${plural(left, 'day')} left.` : `The deadline was ${deadline}.`}`,
          actions: [{ label: 'Open your pact', href: `/pacts/${pact.id}` }],
          footer: ownerFooter,
        };
      }
      case 'changed':
        if (!partner || !e.data.before || !e.data.after) return null;
        return {
          subject: `${owner.name} updated their goal`,
          text: `Before: ${terms(e.data.before)}.\n\nNow: ${terms(e.data.after)}.`,
          actions: [{ label: 'See the pact', href: this.partnerLink(partner.id) }],
          footer: partnerFooter,
        };
      case 'paused':
        if (pact.status !== 'paused') return null;
        return {
          subject: 'Your goal is paused',
          text: `You missed three check-ins in a row, so we’ve paused ${goal}.\n\nReady to pick it up again? Resume whenever you like.`,
          actions: [{ label: 'Resume', href: `/pacts/${pact.id}` }],
          footer: ownerFooter,
        };
      case 'summary': {
        const all = await this.checkIns.findBy({ pactId: pact.id });
        const final = all.find((c) => c.isFinal);
        const result = pact.status === 'completed' ? 'completed' : final?.answer === 'partly' ? 'partly reached' : final?.answer === 'no' ? 'not reached this time' : 'ended without a final answer';
        const counted = all.filter((c) => c.status !== 'waiting' || c.isFinal);
        return {
          subject: `${owner.name}’s goal: ${result}`,
          text: `${goal} by ${deadline}: ${result}.${final?.note ? `\n\n${partner ? 'Their' : 'Your'} note:\n${final.note}` : ''}\n\nCheck-ins answered: ${counted.filter((c) => c.status === 'answered').length} of ${counted.length}.`,
          actions: [...(partner ? [{ label: 'See the pact', href: this.partnerLink(partner.id) }] : []), { label: partner ? 'Start your own pact' : 'Start a new pact', href: '/pacts/new' }],
          footer: partnerFooter,
        };
      }
    }
  }

  private day(at: Date, pact: Pact) {
    return at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: pact.timezone });
  }
}
