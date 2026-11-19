import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, MoreThan, Repository } from 'typeorm';
import { AppError, notFound } from '../../common/errors.js';
import { toUnits, toUsd } from '../../common/money.js';
import { AuditService } from '../../core/audit.service.js';
import { person } from '../challenges/views.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CreditEntry, CreditRequest, type CreditRequestStatus } from '../payments/entities/payment.entities.js';
import { RiskService } from '../risk/risk.service.js';
import { User } from '../users/entities/user.entities.js';
import { CreditsService } from './credits.service.js';
import { keysetPage } from '../../common/cursor.js';

/** The amounts a member can ask for, in dollars. */
export const REQUEST_AMOUNTS = [25, 50, 100] as const;
/** Requests a person can make in 30 days, whatever happened to them. */
export const REQUESTS_PER_MONTH = 3;
const DAY = 86_400_000;

/**
 * Members ask for more credits while buying them isn't open; an admin approves or declines.
 * Approving adds a 'grant' credit entry keyed to the request, so it can only be paid once.
 */
@Injectable()
export class CreditRequestsService {
  constructor(
    @InjectRepository(CreditRequest) private readonly requests: Repository<CreditRequest>,
    @InjectRepository(CreditEntry) private readonly entries: Repository<CreditEntry>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly credits: CreditsService,
    private readonly risk: RiskService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly data: DataSource,
  ) {}

  // ---------- members ----------

  async mine(userId: string) {
    const rows = await this.requests.find({ where: { userId }, order: { createdAt: 'DESC' }, take: 10 });
    const recent = rows.filter((r) => r.createdAt > new Date(Date.now() - 30 * DAY)).length;
    return {
      amounts: REQUEST_AMOUNTS,
      left: Math.max(0, REQUESTS_PER_MONTH - recent),
      requests: rows.map((r) => this.memberView(r)),
    };
  }

  async create(userId: string, amountUsd: number, reason: string) {
    if (!(REQUEST_AMOUNTS as readonly number[]).includes(amountUsd)) throw new AppError('invalid_amount', `Ask for $${REQUEST_AMOUNTS.join(', $')}.`);
    const text = reason.trim().replace(/\s+/g, ' ');
    if (text.length < 10) throw new AppError('reason_too_short', 'Tell us in a sentence what the credits are for.');
    const user = await this.users.findOneByOrFail({ id: userId });
    if (!user.emailVerifiedAt) throw new AppError('email_unverified', 'Confirm your email first, then ask for credits.', HttpStatus.FORBIDDEN);
    if (user.status !== 'active') throw new AppError('account_restricted', 'Your account is under review, so you can’t ask for credits right now.', HttpStatus.FORBIDDEN);
    if (await this.requests.existsBy({ userId, status: 'pending' })) {
      throw new AppError('request_open', 'You already have a request waiting. We’ll let you know when it’s decided.', HttpStatus.CONFLICT);
    }
    const recent = await this.requests.countBy({ userId, createdAt: MoreThan(new Date(Date.now() - 30 * DAY)) });
    if (recent >= REQUESTS_PER_MONTH) {
      throw new AppError('request_limit', `You can ask ${REQUESTS_PER_MONTH} times in 30 days. Try again later.`, HttpStatus.TOO_MANY_REQUESTS);
    }
    try {
      const saved = await this.requests.save(this.requests.create({ userId, amount: toUnits(amountUsd), reason: text.slice(0, 280), status: 'pending' }));
      return this.memberView(saved);
    } catch (e) {
      // Two taps at once: the database allows one open request per person.
      if (e instanceof Error && /UQ_credit_requests_one_pending|duplicate key/.test(e.message)) {
        throw new AppError('request_open', 'You already have a request waiting. We’ll let you know when it’s decided.', HttpStatus.CONFLICT);
      }
      throw e;
    }
  }

  private memberView(r: CreditRequest) {
    return {
      id: r.id,
      amount: toUsd(r.amount),
      granted: r.granted === null ? null : toUsd(r.granted),
      reason: r.reason,
      status: r.status,
      note: r.decisionNote,
      createdAt: r.createdAt.toISOString(),
      decidedAt: r.decidedAt?.toISOString() ?? null,
    };
  }

  // ---------- admins ----------

  async list(status: CreditRequestStatus | 'all' = 'pending', opts: { cursor?: string; limit?: unknown } = {}) {
    const q = this.requests.createQueryBuilder('r').where('TRUE');
    if (status !== 'all') q.andWhere('r.status = :status', { status });
    const { rows, next } = await keysetPage(q, { key: 'r.created_at', id: 'r.id', dir: status === 'pending' ? 'ASC' : 'DESC', ...opts });
    const ids = [...new Set(rows.flatMap((r) => [r.userId, r.decidedById].filter((x): x is string => Boolean(x))))];
    const users = ids.length ? await this.users.findBy({ id: In(ids) }) : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    const since = new Date(Date.now() - 90 * DAY);
    const items = await Promise.all(
      rows.map(async (r) => {
        const u = byId.get(r.userId);
        const [balance, risk, grants, asked] = await Promise.all([
          this.credits.balance(r.userId),
          this.risk.score(r.userId),
          this.entries
            .createQueryBuilder('e')
            .select('COALESCE(SUM(e.amount), 0)', 'sum')
            .where("e.user_id = :id AND e.kind = 'grant' AND e.created_at > :since", { id: r.userId, since })
            .getRawOne<{ sum: string }>(),
          this.requests.countBy({ userId: r.userId }),
        ]);
        const admin = r.decidedById ? byId.get(r.decidedById) : undefined;
        return {
          ...this.memberView(r),
          user: u ? { ...person(u), email: u.email, joined: u.createdAt.toISOString().slice(0, 10), status: u.status } : null,
          balance: toUsd(balance),
          risk,
          granted90d: toUsd(BigInt(grants?.sum ?? '0')),
          requestsTotal: asked,
          decidedBy: admin?.name ?? null,
        };
      }),
    );
    return { items, next };
  }

  async pendingCount() {
    return this.requests.countBy({ status: 'pending' });
  }

  /** Approve (optionally for less than asked) or decline. Each request is decided once. */
  async decide(adminId: string, id: string, approve: boolean, note: string, amountUsd?: number) {
    const r = await this.requests.findOneBy({ id });
    if (!r) throw notFound('credit request');
    if (r.status !== 'pending') throw new AppError('already_decided', 'Another admin already decided this request.', HttpStatus.CONFLICT);
    const granted = approve ? (amountUsd === undefined ? r.amount : toUnits(amountUsd)) : null;
    if (granted !== null && (granted <= 0n || granted > r.amount)) {
      throw new AppError('invalid_amount', `Grant between $1 and the $${toUsd(r.amount)} asked for.`);
    }
    const status: CreditRequestStatus = approve ? 'approved' : 'declined';

    await this.data.transaction(async (m) => {
      // Only the first decision wins, even if two admins click at once.
      const res = await m.update(CreditRequest, { id, status: 'pending' }, { status, granted, decidedById: adminId, decisionNote: note.trim(), decidedAt: new Date() });
      if (!res.affected) throw new AppError('already_decided', 'Another admin already decided this request.', HttpStatus.CONFLICT);
      if (granted) {
        await m.createQueryBuilder().insert().into(CreditEntry).values({ userId: r.userId, challengeId: null, kind: 'grant', bucket: 'welcome', amount: granted, ref: `grant:${id}` }).orIgnore().execute();
      }
    });

    const u = await this.users.findOneBy({ id: r.userId });
    await this.audit.log(adminId, approve ? 'Granted credits' : 'Declined credit request', u ? `@${u.handle}` : r.userId, note.trim(), {
      requestId: id,
      asked: toUsd(r.amount),
      granted: granted === null ? 0 : toUsd(granted),
    });
    await this.notifications.notify(r.userId, approve
      ? {
          kind: 'reward',
          title: `$${toUsd(granted!).toFixed(2)} in credits added`,
          body: granted! < r.amount ? `You asked for $${toUsd(r.amount)}; we added $${toUsd(granted!)}. ${note.trim()}` : 'Your request was approved. The credits are in your Wallet now.',
          href: '/wallet',
          dedupeKey: `credit-request:${id}`,
        }
      : {
          kind: 'problem',
          title: 'Your credit request wasn’t approved',
          body: note.trim(),
          href: '/wallet',
          dedupeKey: `credit-request:${id}`,
        });
  }
}
