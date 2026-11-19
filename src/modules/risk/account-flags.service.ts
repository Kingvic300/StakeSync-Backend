import { HttpStatus, Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AppError, notFound } from '../../common/errors.js';
import { Events, type TamperingEvent } from '../../common/events.js';
import { AuditService } from '../../core/audit.service.js';
import { LogsService } from '../../core/logs/logs.service.js';
import { person } from '../challenges/views.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { User } from '../users/entities/user.entities.js';
import { Appeal, RiskFlag, RiskSignal, type AppealStatus } from './entities/risk.entities.js';
import { RiskService } from './risk.service.js';
import { keysetPage } from '../../common/cursor.js';

/** After a denied appeal, the member waits this long before appealing again. */
const APPEAL_AGAIN_AFTER_MS = 7 * 24 * 3600_000;

const appealView = (a: Appeal) => ({
  id: a.id,
  status: a.status,
  reason: a.reason,
  message: a.message,
  decision: a.decision,
  at: a.createdAt.toISOString(),
  decidedAt: a.decidedAt?.toISOString() ?? null,
});

/**
 * Flags accounts that tamper with requests (restricting them at once and telling them why), and runs
 * the appeal process: the member explains, a reviewer reinstates or denies with a note.
 */
@Injectable()
export class AccountFlagsService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(RiskFlag) private readonly flags: Repository<RiskFlag>,
    @InjectRepository(RiskSignal) private readonly signals: Repository<RiskSignal>,
    @InjectRepository(Appeal) private readonly appeals: Repository<Appeal>,
    private readonly risk: RiskService,
    private readonly notifications: NotificationsService,
    private readonly logs: LogsService,
    private readonly audit: AuditService,
  ) {}

  /** Restricts the account straight away. Already-restricted accounts only get the evidence added. */
  @OnEvent(Events.AccountTampering)
  async onTampering(e: TamperingEvent) {
    try {
      await this.flagForTampering(e);
    } catch (err) {
      void this.logs.error('AccountFlags', err, { userId: e.userId }, { event: e.event });
    }
  }

  async flagForTampering({ userId, event, reason, requestId }: TamperingEvent) {
    const user = await this.users.findOneBy({ id: userId });
    if (!user) return;
    // Evidence for the reviewer, once per request.
    await this.risk.addSignal(userId, 'tampering', reason.slice(0, 300), 100, `tamper:${event}:${requestId ?? new Date().toISOString().slice(0, 16)}`);
    if (user.status !== 'active') return;

    const res = await this.users.update({ id: userId, status: 'active' }, { status: 'restricted', statusReason: reason.slice(0, 500) });
    if (!res.affected) return; // flagged by a parallel request
    const open = await this.flags.findOne({ where: { userId, status: In(['open', 'watching']) }, order: { createdAt: 'DESC' } });
    if (open) await this.flags.update({ id: open.id }, { status: 'restricted', decisionReason: `Automatic: ${reason}`.slice(0, 500) });
    else await this.flags.save(this.flags.create({ userId, score: 100, status: 'restricted', signals: [reason], decisionReason: `Automatic: ${reason}`.slice(0, 500) }));

    this.logs.security('account_flagged', `Account flagged automatically: ${reason}`, { userId, requestId: requestId ?? null }, { event }, 'error');
    await this.audit.log(null, 'Flagged account automatically', `@${user.handle}`, reason, { event });
    await this.notifications.notify(userId, {
      kind: 'problem',
      title: 'Your account has been flagged',
      body: `We flagged your account because ${reason}. While it's flagged you can't join new challenges. Your current stakes and payouts aren't affected. If this is a mistake, appeal and a person will review it.`,
      href: '/appeal',
      dedupeKey: `flag:${userId}:${event}:${new Date().toISOString().slice(0, 10)}`,
      email: true,
    });
  }

  // ---------- the member's side ----------

  /** Whether this account is flagged, why, and where its appeal stands. */
  async standing(userId: string) {
    const user = await this.users.findOneByOrFail({ id: userId });
    const latest = await this.appeals.findOne({ where: { userId }, order: { createdAt: 'DESC' } });
    const flagged = user.status === 'restricted';
    const waitUntil = latest?.status === 'denied' && latest.decidedAt ? new Date(latest.decidedAt.getTime() + APPEAL_AGAIN_AFTER_MS) : null;
    return {
      status: user.status,
      reason: flagged ? user.statusReason : null,
      appeal: latest ? appealView(latest) : null,
      canAppeal: flagged && latest?.status !== 'pending' && !(waitUntil && waitUntil > new Date()),
      appealAgainAt: flagged && waitUntil && waitUntil > new Date() ? waitUntil.toISOString() : null,
    };
  }

  async appeal(userId: string, message: string) {
    const s = await this.standing(userId);
    if (s.status !== 'restricted') throw new AppError('not_flagged', "Your account isn't flagged, so there's nothing to appeal.", HttpStatus.CONFLICT);
    if (s.appeal?.status === 'pending') throw new AppError('appeal_pending', 'Your appeal is already with our team. We’ll let you know when it’s reviewed.', HttpStatus.CONFLICT);
    if (!s.canAppeal) throw new AppError('appeal_too_soon', 'Your last appeal was reviewed recently. You can appeal again after a week.', HttpStatus.CONFLICT);
    const user = await this.users.findOneByOrFail({ id: userId });
    try {
      await this.appeals.save(this.appeals.create({ userId, reason: (s.reason ?? 'Account flagged').slice(0, 500), message: message.trim() }));
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new AppError('appeal_pending', 'Your appeal is already with our team.', HttpStatus.CONFLICT);
      throw e;
    }
    this.logs.app('info', 'Appeals', `@${user.handle} appealed a flag`);
    return this.standing(userId);
  }

  // ---------- the reviewer's side ----------

  async list(status: AppealStatus = 'pending', opts: { cursor?: string; limit?: unknown } = {}) {
    const { rows, next } = await keysetPage(this.appeals.createQueryBuilder('a').where('a.status = :status', { status }), { key: 'a.created_at', id: 'a.id', dir: status === 'pending' ? 'ASC' : 'DESC', ...opts });
    const ids = [...new Set(rows.flatMap((r) => [r.userId, r.decidedById].filter((x): x is string => Boolean(x))))];
    const users = ids.length ? await this.users.findBy({ id: In(ids) }) : [];
    const evidence = rows.length ? await this.signals.find({ where: { userId: In(rows.map((r) => r.userId)), kind: 'tampering' }, order: { createdAt: 'DESC' }, take: 500 }) : [];
    const who = (id: string | null) => {
      const u = users.find((x) => x.id === id);
      return u ? person(u) : null;
    };
    const items = rows.map((a) => ({
      ...appealView(a),
      user: who(a.userId),
      decidedBy: who(a.decidedById),
      evidence: evidence.filter((s) => s.userId === a.userId).slice(0, 10).map((s) => ({ at: s.createdAt.toISOString(), detail: s.detail })),
    }));
    return { items, next };
  }

  /** Approving reinstates the account and closes its risk case; denying keeps the flag and tells the member why. */
  async decide(adminId: string, id: string, approve: boolean, note: string) {
    const a = await this.appeals.findOneBy({ id });
    if (!a) throw notFound('appeal');
    const res = await this.appeals.update({ id, status: 'pending' }, { status: approve ? 'approved' : 'denied', decidedById: adminId, decision: note.trim(), decidedAt: new Date() });
    if (!res.affected) throw new AppError('already_decided', 'Someone already decided this appeal.', HttpStatus.CONFLICT);
    const user = await this.users.findOneByOrFail({ id: a.userId });
    if (approve) {
      await this.users.update({ id: user.id, status: 'restricted' }, { status: 'active', statusReason: null });
      await this.flags.update({ userId: user.id, status: 'restricted' }, { status: 'cleared', decidedById: adminId, decisionReason: `Appeal approved: ${note}`.slice(0, 500) });
    }
    await this.audit.log(adminId, approve ? 'Approved appeal' : 'Denied appeal', `@${user.handle}`, note);
    await this.notifications.notify(user.id, {
      kind: 'problem',
      title: approve ? 'Your appeal was approved' : 'Your appeal was not approved',
      body: approve ? `Your account is back to normal. ${note}` : `${note} You can appeal again in a week if you have more to add.`,
      href: approve ? '/overview' : '/appeal',
      email: true,
    });
    return { status: approve ? 'approved' : 'denied' };
  }
}
