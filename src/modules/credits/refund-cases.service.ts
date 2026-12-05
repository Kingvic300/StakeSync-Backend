import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { AppError, notFound } from '../../common/errors.js';
import { toUnits } from '../../common/money.js';
import { AuditService } from '../../core/audit.service.js';
import { person } from '../challenges/views.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CreditEntry, Deposit, RefundCase, type DepositProvider, type RefundResolution } from '../payments/entities/payment.entities.js';
import { User } from '../users/entities/user.entities.js';
import { keysetPage } from '../../common/cursor.js';

export interface NewRefundCase {
  provider: string;
  externalId: string;
  userId?: string | null;
  amount: string;
  asset: string;
  sender?: string | null;
  memo?: string | null;
  reason: string;
}

/**
 * Money that arrived but couldn't be credited automatically, queued for an admin to refund, credit
 * by hand or dismiss. Opening the same provider transaction twice keeps the first case.
 */
@Injectable()
export class RefundCasesService {
  private readonly log = new Logger('RefundCases');

  constructor(
    @InjectRepository(RefundCase) private readonly cases: Repository<RefundCase>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly audit: AuditService,
    private readonly data: DataSource,
    private readonly notifications: NotificationsService,
  ) {}

  /** Records a case once. Never throws: losing the queue entry must not stop the deposit scan. */
  async open(c: NewRefundCase) {
    try {
      const res = await this.cases
        .createQueryBuilder()
        .insert()
        .into(RefundCase)
        .values({
          provider: c.provider.slice(0, 8),
          externalId: c.externalId.slice(0, 140),
          userId: c.userId ?? null,
          amount: c.amount.slice(0, 40),
          asset: c.asset.slice(0, 16),
          sender: c.sender?.slice(0, 160) ?? null,
          memo: c.memo?.slice(0, 64) ?? null,
          reason: c.reason.slice(0, 300),
        })
        .orIgnore()
        .execute();
      if (res.identifiers.length && res.identifiers[0]) this.log.warn(`Refund case opened: ${c.provider} ${c.externalId}: ${c.reason}`);
    } catch (e) {
      this.log.error(`Couldn't record refund case ${c.provider} ${c.externalId} (${c.reason}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async list(status: 'open' | 'resolved' | 'all', opts: { cursor?: string; limit?: unknown } = {}) {
    const q = this.cases.createQueryBuilder('r').where('TRUE');
    if (status !== 'all') q.andWhere('r.status = :status', { status });
    const { rows, next } = await keysetPage(q, { key: 'r.created_at', id: 'r.id', dir: status === 'open' ? 'ASC' : 'DESC', ...opts });
    const ids = [...new Set(rows.flatMap((r) => [r.userId, r.resolvedById]).filter((x): x is string => !!x))];
    const users = ids.length ? await this.users.findBy({ id: In(ids) }) : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    const items = rows.map((r) => {
      const u = r.userId ? byId.get(r.userId) : undefined;
      return {
        id: r.id,
        createdAt: r.createdAt.toISOString(),
        provider: r.provider,
        externalId: r.externalId,
        amount: r.amount,
        asset: r.asset,
        sender: r.sender,
        memo: r.memo,
        reason: r.reason,
        status: r.status,
        resolution: r.resolution,
        note: r.note,
        reference: r.reference,
        resolvedAt: r.resolvedAt?.toISOString() ?? null,
        resolvedBy: r.resolvedById ? (byId.get(r.resolvedById)?.name ?? null) : null,
        user: u ? { ...person(u), email: u.email } : null,
      };
    });
    return { items, next };
  }

  /** Whether a case was ever opened for this provider transaction (open or resolved). */
  async exists(provider: string, externalId: string) {
    return this.cases.existsBy({ provider: provider.slice(0, 8), externalId: externalId.slice(0, 140) });
  }

  /**
   * The deposit behind an open case was credited by another path (the member's own confirm, or an admin
   * recovery): close it as credited so nobody credits it again. Never throws.
   */
  async closeCredited(provider: string, externalId: string, note: string) {
    try {
      await this.cases.update(
        { provider: provider.slice(0, 8), externalId: externalId.slice(0, 140), status: 'open' },
        { status: 'resolved', resolution: 'credited', note: note.slice(0, 300), resolvedById: null, resolvedAt: new Date() },
      );
    } catch (e) {
      this.log.error(`Couldn't close refund case ${provider} ${externalId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async openCount() {
    return this.cases.countBy({ status: 'open' });
  }

  /**
   * Closes a case: refunded (with the refund's reference), dismissed, or credited. Crediting adds
   * `credits` bought credits to the member, recorded exactly like an automatic deposit (same deposit
   * row and credit ref), so the hold on bank payments and chargeback handling still apply.
   */
  async resolve(adminId: string, id: string, resolution: RefundResolution, note: string, reference?: string, credits?: number) {
    const c = await this.cases.findOneBy({ id });
    if (!c) throw notFound('refund case');
    if (resolution === 'refunded' && !reference?.trim()) throw new AppError('reference_required', 'Add the refund’s transaction hash or bank reference.');
    if (resolution === 'credited' && (!c.userId || !credits || credits <= 0)) {
      throw new AppError('credits_required', c.userId ? 'Enter how many credits to add.' : 'This deposit matches no member, so it can only be refunded or dismissed.');
    }
    const units = resolution === 'credited' ? toUnits(credits!.toFixed(2)) : 0n;
    const closed = await this.data.transaction(async (m) => {
      const res = await m.update(
        RefundCase,
        { id, status: 'open' },
        { status: 'resolved', resolution, note: note.trim().slice(0, 300), reference: reference?.trim().slice(0, 140) || null, resolvedById: adminId, resolvedAt: new Date() },
      );
      if (!res.affected) return false;
      if (resolution === 'credited') {
        const amountMinor = minorUnits(c.amount, c.asset);
        const rate = c.asset === 'USDC' ? '1' : (Number(c.amount) / credits!).toFixed(2);
        await m.createQueryBuilder().insert().into(Deposit).values({ userId: c.userId!, provider: c.provider as DepositProvider, externalId: c.externalId, amountMinor, credits: units, rate, sender: c.sender }).execute();
        await m
          .createQueryBuilder()
          .insert()
          .into(CreditEntry)
          .values({ userId: c.userId!, challengeId: null, kind: 'purchase', bucket: 'bought', amount: units, ref: `deposit:${c.provider}:${c.externalId}` })
          .execute();
      }
      return true;
    });
    if (!closed) throw new AppError('already_resolved', 'Another admin already closed this case. Refresh and check.', HttpStatus.CONFLICT);
    if (resolution === 'credited') {
      await this.notifications.notify(c.userId!, {
        kind: 'reward',
        title: `${credits} credits added`,
        body: `We received ${c.amount} ${c.asset} from you that couldn’t be matched automatically. It’s now ${credits} bought credits.`,
        href: '/wallet',
        dedupeKey: `refund-case-credited:${id}`,
      });
    }
    const label = resolution === 'refunded' ? 'Refunded deposit' : resolution === 'credited' ? 'Credited deposit by hand' : 'Dismissed refund case';
    await this.audit.log(adminId, label, c.userId ?? 'Unmatched deposit', `${c.amount} ${c.asset} (${c.provider} ${c.externalId})${credits ? ` as ${credits} credits` : ''}: ${note.trim()}`, {
      refundCaseId: id,
      reference: reference ?? null,
      credits: credits ?? null,
    });
  }
}

/** A case's amount in its asset's smallest unit: kobo, USDC base units, or stroops for other Stellar assets. */
export function minorUnits(amount: string, asset: string) {
  const decimals = asset === 'NGN' ? 2 : asset === 'USDC' ? 6 : 7;
  const [whole, frac = ''] = amount.trim().split('.');
  const minor = BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
  return minor > 0n ? minor : 1n;
}

