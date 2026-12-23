import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, In, LessThanOrEqual, MoreThan, type EntityManager } from 'typeorm';
import { User } from '../users/entities/user.entities.js';
import { Pact, PactCheckIn, PactPartner } from './entities/pact.entities.js';
import { PactEmailsService } from './pact-emails.service.js';
import { finishPact, INVITE_DAYS } from './pact-links.service.js';
import { latestDue, nextAfter } from './pact-schedule.js';
import { PactTokens, tokenHash } from './pact-tokens.js';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const REMIND_AFTER_MS = 24 * HOUR_MS;
const MISSED_AFTER_MS = 48 * HOUR_MS;
const FINAL_CLOSES_AFTER_MS = 7 * DAY_MS;
const MISSES_TO_PAUSE = 3;

/** When a check-in's own email went out. The 24 and 48 hour clocks start there, not at 9:00 am. */
const SENT = `JOIN pact_emails e ON e.check_in_id = c.id AND e.type IN ('check_in', 'final') AND e.status = 'sent'`;
/** Pacts of suspended and closed accounts stand still. */
const LIVE_OWNER = `JOIN users u ON u.id = p.owner_id AND u.status NOT IN ('suspended', 'closed')`;

/** Moves pacts along: check-ins at 9:00 am, reminders, missed alerts, pauses and endings. */
@Injectable()
export class PactJobsService {
  private readonly log = new Logger('PactJobs');
  private running = false;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly emails: PactEmailsService,
    private readonly tokens: PactTokens,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async everyMinute() {
    if (this.running) return;
    this.running = true;
    try {
      await this.tick();
    } catch (e) {
      this.log.error('Pact job failed', e instanceof Error ? e.stack : e);
    } finally {
      this.running = false;
    }
  }

  /** One pass at a given time. Safe to run twice or on two servers: each step locks the pact and checks again. */
  async tick(now = new Date()) {
    await this.expireInvites(now);
    await this.openDue(now);
    await this.remind(now);
    await this.markMissed(now);
    await this.finish(now);
    await this.emails.flush(now);
  }

  private ago = (now: Date, ms: number) => new Date(now.getTime() - ms);

  /** Runs `fn` with the pact locked. One pact's failure never stops the others. */
  private async each(rows: { pactId: string; checkInId?: string }[], fn: (m: EntityManager, pact: Pact, checkIn: PactCheckIn | null) => Promise<void>) {
    for (const r of rows) {
      try {
        await this.db.transaction(async (m) => {
          const pact = await m.findOne(Pact, { where: { id: r.pactId }, lock: { mode: 'pessimistic_write' } });
          if (pact) await fn(m, pact, r.checkInId ? await m.findOneBy(PactCheckIn, { id: r.checkInId }) : null);
        });
      } catch (e) {
        this.log.error(`Pact ${r.pactId} failed`, e instanceof Error ? e.stack : e);
      }
    }
  }

  private async expireInvites(now: Date) {
    await this.db.manager.update(PactPartner, { status: 'invited', invitedAt: LessThanOrEqual(this.ago(now, INVITE_DAYS * DAY_MS)) }, { status: 'expired' });
  }

  private async openDue(now: Date) {
    const rows = await this.db.query<{ pactId: string }[]>(`SELECT p.id AS "pactId" FROM pacts p ${LIVE_OWNER} WHERE p.status = 'active' AND p.next_check_in_at <= $1 ORDER BY p.next_check_in_at LIMIT 1000`, [now]);
    await this.each(rows, async (m, pact) => {
      if (pact.status !== 'active' || !pact.nextCheckInAt || pact.nextCheckInAt > now) return;
      const due = latestDue(pact, now);
      if (!due) return;
      const owner = await m.findOneByOrFail(User, { id: pact.ownerId });
      const id = randomUUID();
      const added = await m
        .createQueryBuilder()
        .insert()
        .into(PactCheckIn)
        .values({ id, pactId: pact.id, dueAt: due.dueAt, isFinal: due.isFinal, tokenHash: tokenHash(this.tokens.checkIn(id)) })
        .orIgnore()
        .returning('id')
        .execute();
      if ((added.raw as unknown[]).length && owner.email) {
        await this.emails.queue(m, [{ pactId: pact.id, type: due.isFinal ? 'final' : 'check_in', recipient: owner.email, key: `check-in:${id}`, checkInId: id }], now);
      }
      await m.update(Pact, { id: pact.id }, { nextCheckInAt: nextAfter(pact, due.dueAt)?.dueAt ?? null });
    });
  }

  private async remind(now: Date) {
    const rows = await this.waitingSince(this.ago(now, REMIND_AFTER_MS), `AND NOT EXISTS (SELECT 1 FROM pact_emails r WHERE r.check_in_id = c.id AND r.type = 'reminder')`);
    await this.each(rows, async (m, pact, c) => {
      if (pact.status !== 'active' || c?.status !== 'waiting') return;
      const owner = await m.findOneByOrFail(User, { id: pact.ownerId });
      if (owner.email) await this.emails.queue(m, [{ pactId: pact.id, type: 'reminder', recipient: owner.email, key: `reminder:${c.id}`, checkInId: c.id }], now);
    });
  }

  private async markMissed(now: Date) {
    const rows = await this.waitingSince(this.ago(now, MISSED_AFTER_MS));
    await this.each(rows, async (m, pact, c) => {
      if (pact.status !== 'active' || c?.status !== 'waiting') return;
      await m.update(PactCheckIn, { id: c.id }, { status: 'missed', missedAt: now });
      await this.emails.queuePartners(m, pact.id, 'missed', `missed:${c.id}`, now, { checkInId: c.id });
      // The final check-in ends the pact by itself a week later.
      if (c.isFinal) return;
      const recent = await m.find(PactCheckIn, {
        where: { pactId: pact.id, status: In(['answered', 'missed']), ...(pact.resumedAt ? { dueAt: MoreThan(pact.resumedAt) } : {}) },
        order: { dueAt: 'DESC' },
        take: MISSES_TO_PAUSE,
      });
      if (recent.length < MISSES_TO_PAUSE || recent.some((x) => x.status !== 'missed')) return;
      await m.update(Pact, { id: pact.id }, { status: 'paused', nextCheckInAt: null });
      const owner = await m.findOneByOrFail(User, { id: pact.ownerId });
      if (owner.email) await this.emails.queue(m, [{ pactId: pact.id, type: 'paused', recipient: owner.email, key: `paused:${c.id}` }], now);
    });
  }

  private async finish(now: Date) {
    const unanswered = await this.db.query<{ pactId: string }[]>(
      `SELECT p.id AS "pactId" FROM pacts p ${LIVE_OWNER}
         JOIN pact_check_ins c ON c.pact_id = p.id AND c.is_final AND c.status <> 'answered'
         LEFT JOIN pact_emails e ON e.check_in_id = c.id AND e.type = 'final' AND e.status = 'sent'
        WHERE p.status = 'active' AND COALESCE(e.sent_at, c.due_at) <= $1 LIMIT 1000`,
      [this.ago(now, FINAL_CLOSES_AFTER_MS)],
    );
    await this.each(unanswered, async (m, pact) => {
      if (pact.status === 'active') await finishPact(m, this.emails, pact, 'ended', now);
    });
    // Paused all the way to the deadline: there's no final check-in, and partners stay undisturbed.
    const paused = await this.db.query<{ pactId: string }[]>(`SELECT p.id AS "pactId" FROM pacts p ${LIVE_OWNER} WHERE p.status = 'paused' AND p.deadline <= ($1::timestamptz AT TIME ZONE p.timezone)::date LIMIT 1000`, [now]);
    await this.each(paused, async (m, pact) => {
      if (pact.status === 'paused' && !nextAfter(pact, now)) await finishPact(m, this.emails, pact, 'ended', now, false);
    });
  }

  private waitingSince(sentBefore: Date, extra = '') {
    return this.db.query<{ pactId: string; checkInId: string }[]>(
      `SELECT p.id AS "pactId", c.id AS "checkInId" FROM pact_check_ins c JOIN pacts p ON p.id = c.pact_id AND p.status = 'active' ${LIVE_OWNER} ${SENT}
        WHERE c.status = 'waiting' AND e.sent_at <= $1 ${extra} ORDER BY e.sent_at LIMIT 1000`,
      [sentBefore],
    );
  }
}
