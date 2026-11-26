import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, In, IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { ADMIN_ROLES, type AdminRole } from '../../common/auth.js';
import { AppError, conflict, forbidden, notFound } from '../../common/errors.js';
import { toUsd, USDC } from '../../common/money.js';
import { PROVIDER_LABELS } from '../../common/providers.js';
import { AuditService } from '../../core/audit.service.js';
import { SettingsService } from '../../core/settings.service.js';
import { Challenge, Participant } from '../challenges/entities/challenge.entities.js';
import { settleAfter } from '../challenges/schedule.js';
import { person } from '../challenges/views.js';
import { Dispute } from '../disputes/entities/dispute.entity.js';
import { Organization } from '../organizations/entities/organization.entities.js';
import { PaystackService } from '../credits/paystack.service.js';
import { CreditEntry, Deposit, LedgerEntry, Purchase, SponsorContribution, Withdrawal, type CreditBucket } from '../payments/entities/payment.entities.js';
import { EscrowChain } from '../payments/chain/escrow-chain.js';
import { RiskFlag, RiskSignal } from '../risk/entities/risk.entities.js';
import { RiskService } from '../risk/risk.service.js';
import { ConnectedAccount, User, Wallet } from '../users/entities/user.entities.js';
import { Verification } from '../verification/entities/verification.entities.js';
import { AuditEntry } from './entities/admin.entities.js';
import { plural } from '../../common/plural.js';
import { keysetPage, stampSql } from '../../common/cursor.js';

const DAY = 86_400_000;

/**
 * Time bucket for revenue sums: exact for the last 31 days (the 30-day totals need it), the UTC day
 * before that (the monthly chart only needs the month). Keeps the grouped row count small.
 */
const BUCKET = (col: string) =>
  `CASE WHEN ${col} > now() - interval '31 days' THEN ${col} ELSE date_trunc('day', ${col} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' END`;

@Injectable()
export class AdminService {
  constructor(
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Verification) private readonly verifications: Repository<Verification>,
    @InjectRepository(Dispute) private readonly disputes: Repository<Dispute>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Wallet) private readonly wallets: Repository<Wallet>,
    @InjectRepository(ConnectedAccount) private readonly connections: Repository<ConnectedAccount>,
    @InjectRepository(Organization) private readonly orgs: Repository<Organization>,
    @InjectRepository(RiskFlag) private readonly flags: Repository<RiskFlag>,
    @InjectRepository(RiskSignal) private readonly signals: Repository<RiskSignal>,
    @InjectRepository(LedgerEntry) private readonly ledger: Repository<LedgerEntry>,
    @InjectRepository(AuditEntry) private readonly auditRows: Repository<AuditEntry>,
    @InjectRepository(SponsorContribution) private readonly sponsorRows: Repository<SponsorContribution>,
    @InjectRepository(CreditEntry) private readonly creditRows: Repository<CreditEntry>,
    @InjectRepository(Purchase) private readonly purchaseRows: Repository<Purchase>,
    @InjectRepository(Withdrawal) private readonly withdrawalRows: Repository<Withdrawal>,
    private readonly chain: EscrowChain,
    private readonly paystack: PaystackService,
    private readonly risk: RiskService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  // ---------- overview (PRD §29) ----------

  async overview() {
    const active = await this.challenges.findBy({ status: In(['open', 'live', 'settling']) });
    // Everything runs on credits: sponsor pools count only in running bought-credit challenges.
    const pools = active.filter((c) => c.currency === 'credits' && c.creditPool === 'bought').reduce((s, c) => s + c.sponsorPool, 0n);
    // Credits locked in running challenges, by kind: unsettled stakes plus sponsor pools.
    const held = async (pool: 'bought' | 'welcome') => {
      const cs = active.filter((c) => c.currency === 'credits' && c.creditPool === pool);
      if (!cs.length) return 0n;
      const r = await this.participants
        .createQueryBuilder('p')
        .select('COALESCE(SUM(p.stake), 0)', 'sum')
        .where("p.challenge_id IN (:...ids) AND p.status IN ('active', 'completed', 'failed') AND p.settled = false", { ids: cs.map((c) => c.id) })
        .getRawOne<{ sum: string }>();
      return BigInt(r?.sum ?? '0') + cs.reduce((s, c) => s + c.sponsorPool, 0n);
    };
    const [heldBought, heldWelcome] = await Promise.all([held('bought'), held('welcome')]);
    // Every bought credit sitting in members' balances: what withdrawals could be asked for.
    const owed = await this.creditRows.createQueryBuilder('e').select('COALESCE(SUM(e.amount), 0)', 'sum').where("e.bucket = 'bought'").getRawOne<{ sum: string }>();
    const participants = active.reduce((s, c) => s + c.participantCount, 0);
    const week = new Date(Date.now() - 7 * DAY);
    const decided = await this.verifications.createQueryBuilder('v').select('v.state', 'state').addSelect('COUNT(*)::int', 'n').where('v.decided_at > :week', { week }).groupBy('v.state').getRawMany<{ state: string; n: number }>();
    const n = (s: string) => decided.find((d) => d.state === s)?.n ?? 0;
    const totalDecided = n('verified') + n('failed') + n('excused') + n('disputed');
    const month = new Date(Date.now() - 30 * DAY);
    const failures = await this.verifications.countBy({ decidedAt: MoreThan(month), state: In(['failed', 'disputed']) });
    const overturned = await this.disputes.countBy({ decidedAt: MoreThan(month), status: 'approved' });
    const closed = await this.disputes.find({ where: { decidedAt: MoreThan(month) }, select: { createdAt: true, decidedAt: true } });
    const hours = closed.map((d) => (d.decidedAt!.getTime() - d.createdAt.getTime()) / 3600_000).sort((a, b) => a - b);
    const weekly: number[] = [];
    for (let w = 5; w >= 0; w--) {
      const at = new Date(Date.now() - w * 7 * DAY);
      weekly.push(
        await this.participants
          .createQueryBuilder('p')
          .innerJoin(Challenge, 'c', 'c.id = p.challenge_id')
          .where("p.status IN ('active', 'completed', 'failed') AND p.activated_at <= :at AND c.starts_at <= :at AND c.ends_at > :at", { at })
          .getCount(),
      );
    }
    return {
      activeChallenges: active.length,
      participants,
      sponsorPools: toUsd(pools),
      /** Credits locked in open, live and settling challenges (stakes + sponsor pools). */
      creditsHeld: { bought: toUsd(heldBought), welcome: toUsd(heldWelcome) },
      /** Bought credits in members' balances, not staked: the most that could be withdrawn. */
      boughtOwed: toUsd(BigInt(owed?.sum ?? '0')),
      verifyRate: totalDecided ? Math.round(((n('verified') + n('excused')) / totalDecided) * 1000) / 10 : 100,
      falseFailures: failures + overturned ? Math.round((overturned / (failures + overturned)) * 1000) / 10 : 0,
      openDisputes: await this.disputes.countBy({ status: In(['new', 'in_review', 'waiting_on_user']) }),
      medianDisputeHours: hours.length ? Math.round(hours[Math.floor(hours.length / 2)]) : 0,
      openRiskCases: await this.flags.countBy({ status: 'open' }),
      verificationFailures: n('failed'),
      flaggedChallenges: await this.challenges.countBy({ moderationHold: Not(IsNull()) }),
      weekly,
    };
  }

  /**
   * Platform-wide totals for headers and chips. The list endpoints stop at 200 to 300 rows, so
   * counting what they return would under-report once the platform grows.
   */
  async counts() {
    const week = new Date(Date.now() - 7 * DAY);
    const [byUser, newUsers, byChallenge, paused, seen] = await Promise.all([
      this.users.createQueryBuilder('u').select('u.status', 'status').addSelect('COUNT(*)::int', 'n').groupBy('u.status').getRawMany<{ status: string; n: number }>(),
      this.users.count({ where: { createdAt: MoreThan(week), status: Not('closed') } }),
      this.challenges.createQueryBuilder('c').select('c.status', 'status').addSelect('COUNT(*)::int', 'n').groupBy('c.status').getRawMany<{ status: string; n: number }>(),
      this.challenges.countBy({ moderationHold: Not(IsNull()), status: In(['pending_chain', 'open', 'live', 'settling']) }),
      // Active = used the app: sign-ins and token refreshes (every 15 minutes while open) set last_active_at.
      this.users
        .createQueryBuilder('u')
        .select(`COUNT(*) FILTER (WHERE u.last_active_at > now() - interval '1 day')::int`, 'day')
        .addSelect(`COUNT(*) FILTER (WHERE u.last_active_at > now() - interval '7 days')::int`, 'week')
        .addSelect(`COUNT(*) FILTER (WHERE u.last_active_at > now() - interval '30 days')::int`, 'month')
        .addSelect(`COUNT(*) FILTER (WHERE u.last_active_at > now() - interval '15 minutes')::int`, 'now')
        .where("u.status <> 'closed' AND u.admin_role IS NULL")
        .getRawOne<{ day: number; week: number; month: number; now: number }>(),
    ]);
    const u = (s: string) => byUser.find((r) => r.status === s)?.n ?? 0;
    const c = (s: string) => byChallenge.find((r) => r.status === s)?.n ?? 0;
    return {
      users: {
        total: u('active') + u('restricted') + u('suspended'),
        active: u('active'),
        restricted: u('restricted'),
        suspended: u('suspended'),
        newThisWeek: newUsers,
        /** Members (not admins) who used the app in the last 15 minutes, 24 hours, 7 and 30 days. */
        activeNow: seen?.now ?? 0,
        activeToday: seen?.day ?? 0,
        activeWeek: seen?.week ?? 0,
        activeMonth: seen?.month ?? 0,
      },
      challenges: {
        total: byChallenge.reduce((sum, r) => sum + r.n, 0),
        open: c('pending_chain') + c('open'),
        live: c('live'),
        settling: c('settling'),
        ended: c('ended'),
        cancelled: c('cancelled'),
        paused,
      },
    };
  }

  /**
   * Every queue's size in one query, for the nav badges and the overview. The lists themselves load a
   * page at a time, so their length can't be used as a count.
   */
  async queueCounts() {
    const [r] = (await this.creditRows.query(`
      WITH visible AS (
        SELECT d.* FROM disputes d JOIN challenges c ON c.id = d.challenge_id
        WHERE d.status IN ('new', 'in_review', 'waiting_on_user') AND (NOT c.on_chain OR d.chain_open_status = 'confirmed')
      )
      SELECT
        (SELECT COUNT(*) FROM visible)::int AS disputes,
        (SELECT COUNT(*) FROM visible WHERE status = 'waiting_on_user')::int AS "disputesWaiting",
        (SELECT ${stampSql('due_at')} FROM visible ORDER BY due_at LIMIT 1) AS "disputeNextDue",
        (SELECT priority FROM visible ORDER BY due_at LIMIT 1) AS "disputeNextPriority",
        (SELECT COUNT(*) FROM proof_submissions WHERE status = 'pending_review')::int AS reviews,
        (SELECT COUNT(*) FROM proof_submissions WHERE status = 'pending_review' AND cardinality(flags) > 0)::int AS "reviewsFlagged",
        (SELECT COUNT(*) FROM risk_flags WHERE status = 'open')::int AS risk,
        (SELECT COUNT(*) FROM risk_flags WHERE status = 'open' AND score >= 80)::int AS "riskHigh",
        (SELECT COUNT(*) FROM risk_flags WHERE status = 'open' AND score >= 90)::int AS "riskCritical",
        (SELECT COUNT(DISTINCT (kind, target_id)) FROM reports WHERE status = 'open')::int AS reports,
        (SELECT COUNT(*) FROM approvals WHERE status = 'pending')::int AS approvals,
        (SELECT COUNT(*) FROM credit_requests WHERE status = 'pending')::int AS "creditRequests",
        (SELECT COALESCE(SUM(amount), 0)::text FROM credit_requests WHERE status = 'pending') AS "creditRequested",
        (SELECT ${stampSql('MIN(created_at)')} FROM credit_requests WHERE status = 'pending') AS "creditOldest",
        (SELECT COUNT(*) FROM appeals WHERE status = 'pending')::int AS appeals,
        (SELECT COUNT(*) FROM withdrawals WHERE status IN ('requested', 'approved', 'sending'))::int AS withdrawals,
        (SELECT COUNT(*) FROM refund_cases WHERE status = 'open')::int AS refunds
    `)) as [Record<string, string | number | null>];
    return {
      ...r,
      creditRequested: toUsd(BigInt((r.creditRequested as string | null) ?? '0')),
      creditOldest: r.creditOldest ?? null,
      disputeNextDue: r.disputeNextDue ?? null,
    };
  }

  // ---------- users ----------

  async listUsers(q?: string, status?: string, opts: { cursor?: string; limit?: unknown } = {}) {
    const qb = this.users.createQueryBuilder('u').where("u.status != 'closed'");
    if (q) qb.andWhere(new Brackets((w) => w.where('u.handle ILIKE :q', { q: `%${q}%` }).orWhere('u.name ILIKE :q').orWhere('u.email ILIKE :q')));
    if (status) qb.andWhere('u.status = :status', { status });
    const { rows, next } = await keysetPage(qb, { key: 'u.created_at', id: 'u.id', ...opts });
    return { items: await this.userRows(rows), next };
  }

  /** Rows for a page of users: participations, connections and wallets in three queries, not three per user. */
  private async userRows(users: User[]) {
    if (!users.length) return [];
    const ids = users.map((u) => u.id);
    const [trusts, parts, conns, wallets] = await Promise.all([
      Promise.all(users.map((u) => this.risk.trust(u.id))),
      this.participants.find({ where: { userId: In(ids), status: Not('pending') }, select: { id: true, userId: true, status: true, completed: true, stake: true } }),
      this.connections.find({ where: { userId: In(ids) }, select: { id: true, userId: true, provider: true, username: true } }),
      this.wallets.find({ where: { userId: In(ids) }, select: { id: true, userId: true } }),
    ]);
    return users.map((u, i) => this.rowFor(u, trusts[i], parts.filter((p) => p.userId === u.id), conns.filter((c) => c.userId === u.id), wallets.filter((w) => w.userId === u.id)));
  }

  /** Who a risk case is about, for the four-eyes request. */
  async riskFlagOwner(id: string) {
    const f = await this.flags.findOneBy({ id });
    if (!f) return null;
    const u = await this.users.findOne({ where: { id: f.userId }, select: { id: true, handle: true } });
    return { userId: f.userId, user: { handle: u?.handle ?? '' } };
  }

  private async userRow(u: User) {
    const [trust, parts, conns, wallets] = await Promise.all([
      this.risk.trust(u.id),
      this.participants.findBy({ userId: u.id, status: Not('pending') }),
      this.connections.findBy({ userId: u.id }),
      this.wallets.findBy({ userId: u.id }),
    ]);
    return this.rowFor(u, trust, parts, conns, wallets);
  }

  private rowFor(u: User, trust: Awaited<ReturnType<RiskService['trust']>>, parts: Pick<Participant, 'status' | 'completed' | 'stake'>[], conns: Pick<ConnectedAccount, 'provider' | 'username'>[], wallets: unknown[]) {
    return {
      id: u.id,
      person: person(u),
      email: u.email,
      joined: u.createdAt.toISOString().slice(0, 10),
      level: trust.level,
      active: parts.filter((p) => p.status === 'active').length,
      completed: parts.filter((p) => p.completed).length,
      staked: toUsd(parts.filter((p) => p.status === 'active').reduce((s, p) => s + p.stake, 0n)),
      risk: trust.score,
      status: u.status === 'active' ? 'Active' : u.status === 'restricted' ? 'Restricted' : 'Suspended',
      statusReason: u.statusReason,
      accounts: [...conns.map((c) => PROVIDER_LABELS[c.provider]), ...(wallets.length ? ['Solana'] : [])],
      connections: conns.map((c) => ({ provider: PROVIDER_LABELS[c.provider], username: c.username })),
      /** Social handles the person saved on their profile (bare handle, no @). Null when not given. */
      socials: { x: u.xHandle, linkedin: u.linkedinHandle, instagram: u.instagramHandle },
    };
  }

  async userDetail(handle: string) {
    const u = await this.users.findOneBy({ handle: handle.toLowerCase() });
    if (!u) throw notFound('user');
    const [row, signals, flags, parts, wallets] = await Promise.all([
      this.userRow(u),
      this.signals.find({ where: { userId: u.id }, order: { createdAt: 'DESC' }, take: 50 }),
      this.flags.find({ where: { userId: u.id }, order: { createdAt: 'DESC' } }),
      this.participants.find({ where: { userId: u.id }, relations: { challenge: true }, order: { createdAt: 'DESC' }, take: 50 }),
      this.wallets.findBy({ userId: u.id }),
    ]);
    return {
      ...row,
      signals: signals.map((s) => ({ at: s.createdAt.toISOString(), kind: s.kind, detail: s.detail, weight: s.weight })),
      flags: flags.map((f) => ({ id: f.id, status: f.status, score: f.score, at: f.createdAt.toISOString() })),
      challenges: parts.map((p) => ({ id: p.challenge!.slug, title: p.challenge!.title, status: p.status, stake: toUsd(p.stake), joinFee: toUsd(p.joinFee), penalty: toUsd(p.penalty), claimable: toUsd(p.claimable), claimed: p.claimed, leaveFee: toUsd(p.leaveFee), leftAt: p.leftAt?.toISOString() ?? null, rank: p.rank, progress: p.progress, freezeUsed: p.freezeUsed, completed: p.verifiedCount, missed: p.missedCount, excused: p.excusedCount, settled: p.settled })),
      wallets: wallets.map((w) => ({ address: w.address, kind: w.kind, fundedBy: w.fundedBy })),
    };
  }

  async reinstate(adminId: string, handle: string, reason: string) {
    const u = await this.users.findOneBy({ handle: handle.toLowerCase() });
    if (!u) throw notFound('user');
    await this.users.update({ id: u.id }, { status: 'active', statusReason: null });
    await this.flags.update({ userId: u.id, status: 'restricted' }, { status: 'cleared', decidedById: adminId, decisionReason: reason });
    await this.audit.log(adminId, 'Reinstated account', `@${u.handle}`, reason);
  }

  /** Everyone in a challenge, with their result and connected accounts, for the admin challenge sheet. */
  async challengeParticipants(slug: string) {
    const c = await this.challenges.findOneBy({ slug });
    if (!c) throw notFound('challenge');
    const ps = await this.participants.find({ where: { challengeId: c.id, status: Not('pending') }, order: { rank: 'ASC' } });
    const users = ps.length ? await this.users.findBy({ id: In(ps.map((p) => p.userId)) }) : [];
    const byId = new Map((await this.userRows(users)).map((r) => [r.id, r]));
    const userById = new Map(users.map((u) => [u.id, u]));
    const days = ps.length ? await this.verifications.find({ where: { challengeId: c.id, participantId: In(ps.map((p) => p.id)) }, order: { period: 'ASC' } }) : [];
    return ps.map((p) => {
      const u = byId.get(p.userId);
      const usr = userById.get(p.userId);
      return {
        handle: u?.person.handle ?? '',
        name: u?.person.name ?? '',
        email: u?.email ?? null,
        joined: usr?.createdAt.toISOString().slice(0, 10) ?? null,
        accountStatus: u?.status ?? null,
        statusReason: usr?.statusReason ?? null,
        risk: u?.risk ?? null,
        level: u?.level ?? null,
        status: p.status,
        rank: p.rank,
        previousRank: p.previousRank,
        verified: p.verifiedCount,
        missed: p.missedCount,
        excused: p.excusedCount,
        progress: p.progress,
        completed: p.completed,
        settled: p.settled,
        stake: toUsd(p.stake),
        joinFee: toUsd(p.joinFee),
        penalty: toUsd(p.penalty),
        claimable: toUsd(p.claimable),
        claimed: p.claimed,
        leaveFee: toUsd(p.leaveFee),
        leftAt: p.leftAt?.toISOString() ?? null,
        freezeUsed: p.freezeUsed,
        freezeFrom: p.freezeFrom,
        wallet: p.wallet,
        walletKind: p.walletKind,
        acceptedAt: p.acceptedAt.toISOString(),
        activatedAt: p.activatedAt?.toISOString() ?? null,
        connections: u?.connections ?? [],
        socials: u?.socials ?? { x: null, linkedin: null, instagram: null },
        days: days
          .filter((d) => d.participantId === p.id)
          .map((d) => ({ period: d.period, state: d.state, provider: d.provider, detail: d.detail, units: d.units, attempts: d.attempts, decidedAt: d.decidedAt?.toISOString() ?? null, nextAttemptAt: d.nextAttemptAt?.toISOString() ?? null, evidence: d.evidence ?? {} })),
      };
    });
  }

  async userIdForHandle(handle: string) {
    const u = await this.users.findOneBy({ handle: handle.toLowerCase() });
    if (!u) throw notFound('user');
    return u;
  }

  // ---------- risk ----------

  async riskFlags(status?: string, opts: { cursor?: string; limit?: unknown } = {}) {
    const statuses = status ? [status] : ['open', 'watching', 'restricted'];
    const { rows, next } = await keysetPage(this.flags.createQueryBuilder('f').where('f.status IN (:...statuses)', { statuses }), { key: 'f.score', id: 'f.id', numeric: true, ...opts });
    const ids = [...new Set(rows.flatMap((r) => [r.userId, ...r.linkedUserIds]))];
    const users = ids.length ? await this.users.findBy({ id: In(ids) }) : [];
    const p = (id: string) => person(users.find((u) => u.id === id) ?? { name: 'Unknown', handle: '', hue: 0, avatarUrl: null });
    const items = rows.map((r) => ({
      id: r.id,
      user: p(r.userId),
      userId: r.userId,
      score: r.score,
      status: r.status[0].toUpperCase() + r.status.slice(1),
      signals: r.signals,
      linked: r.linkedUserIds.map(p),
      value: toUsd(r.value),
      raised: r.createdAt.toISOString(),
    }));
    return { items, next };
  }

  async setRisk(adminId: string, id: string, status: 'watching' | 'cleared', reason: string) {
    const f = await this.flags.findOneBy({ id });
    if (!f) throw notFound('risk case');
    await this.flags.update({ id }, { status, decidedById: adminId, decisionReason: reason });
    await this.audit.log(adminId, `Marked ${status}`, `Risk flag ${id}`, reason);
  }

  // ---------- challenges ----------

  async listChallenges(status?: string, opts: { cursor?: string; limit?: unknown; q?: string; filter?: string; kind?: string } = {}) {
    const qb = this.challenges.createQueryBuilder('c').where('TRUE');
    if (status) qb.andWhere('c.status = :status', { status });
    // The admin page's chips: running (open or live), flagged, settling, ended.
    if (opts.filter === 'live') qb.andWhere("c.status IN ('pending_chain', 'open', 'live')");
    else if (opts.filter === 'flagged') qb.andWhere('c.moderation_hold IS NOT NULL');
    else if (opts.filter === 'settling') qb.andWhere("c.status = 'settling'");
    else if (opts.filter === 'ended') qb.andWhere("c.status IN ('ended', 'cancelled')");
    if (opts.kind === 'bought' || opts.kind === 'welcome') qb.andWhere("c.currency = 'credits' AND COALESCE(c.credit_pool, 'welcome') = :pool", { pool: opts.kind });
    else if (opts.kind === 'other') qb.andWhere("c.currency <> 'credits'");
    if (opts.q) qb.andWhere('(c.title ILIKE :q OR c.slug ILIKE :q)', { q: `%${opts.q.replace(/[%_\\]/g, '')}%` });
    const { rows, next } = await keysetPage(qb, { key: 'c.starts_at', id: 'c.id', ...opts });
    const ids = rows.map((c) => c.id);
    const [stakedRows, stateRows, disputeRows] = ids.length
      ? await Promise.all([
          this.participants
            .createQueryBuilder('p')
            .select('p.challenge_id', 'id')
            .addSelect("COALESCE(SUM(p.stake) FILTER (WHERE p.settled = false), 0)::text", 'unsettled')
            .addSelect("COALESCE(SUM(p.stake) FILTER (WHERE p.claimed = false), 0)::text", 'unclaimed')
            .where("p.challenge_id IN (:...ids) AND p.status IN ('active', 'completed', 'failed')", { ids })
            .groupBy('p.challenge_id')
            .getRawMany<{ id: string; unsettled: string; unclaimed: string }>(),
          this.verifications.createQueryBuilder('v').select('v.challenge_id', 'id').addSelect('v.state', 'state').addSelect('COUNT(*)::int', 'n').where('v.challenge_id IN (:...ids)', { ids }).groupBy('v.challenge_id').addGroupBy('v.state').getRawMany<{ id: string; state: string; n: number }>(),
          this.disputes.createQueryBuilder('d').select('d.challenge_id', 'id').addSelect('COUNT(*)::int', 'n').where('d.challenge_id IN (:...ids)', { ids }).groupBy('d.challenge_id').getRawMany<{ id: string; n: number }>(),
        ])
      : [[], [], []];
    const creators = rows.length ? await this.users.findBy({ id: In([...new Set(rows.map((c) => c.creatorId))]) }) : [];
    const orgs = rows.length ? await this.orgs.findBy({ id: In(rows.map((c) => c.orgId).filter((x): x is string => Boolean(x))) }) : [];
    const items = await Promise.all(
      rows.map(async (c) => {
        // Credit challenges pay out in full at settlement, so what's held is every unsettled stake (people who
        // left stay in the pot as forfeits). On-chain stakes stay in the vault until each finisher claims.
        const credits = c.currency === 'credits';
        const s = stakedRows.find((x) => x.id === c.id);
        const staked = { sum: (credits ? s?.unsettled : s?.unclaimed) ?? '0' };
        const closed = c.status === 'ended' || c.status === 'cancelled';
        const v = stateRows.filter((x) => x.id === c.id);
        const cnt = (s: string) => v.find((x) => x.state === s)?.n ?? 0;
        const total = cnt('verified') + cnt('failed') + cnt('excused') + cnt('disputed');
        const status = c.moderationHold ? 'Paused' : ({ pending_chain: 'Open', open: 'Open', live: 'Live', settling: 'Settling', ended: 'Ended', cancelled: 'Ended' } as const)[c.status];
        return {
          id: c.slug,
          title: c.title,
          host: orgs.find((o) => o.id === c.orgId)?.name ?? creators.find((u) => u.id === c.creatorId)?.name ?? '',
          status,
          participants: c.participantCount,
          escrow: credits && closed ? 0 : toUsd(BigInt(staked?.sum ?? '0') + c.sponsorPool),
          currency: c.currency,
          creditPool: credits ? c.creditPool : undefined,
          sponsor: toUsd(c.sponsorPool),
          verifyRate: total ? Math.round(((cnt('verified') + cnt('excused')) / total) * 1000) / 10 : 100,
          disputes: disputeRows.find((x) => x.id === c.id)?.n ?? 0,
          flagged: c.moderationHold ?? undefined,
          providers: c.providers.map((p) => PROVIDER_LABELS[p]),
          address: c.vaultPda ? `${c.vaultPda.slice(0, 4)}…${c.vaultPda.slice(-4)}` : '—',
          vault: c.vaultPda,
        };
      }),
    );
    return { items, next };
  }

  /** Unlist or pause a challenge (no new joins, hidden from discovery). Running escrow is untouched. */
  async hold(adminId: string, slug: string, reason: string | null) {
    const c = await this.challenges.findOneBy({ slug });
    if (!c) throw notFound('challenge');
    await this.challenges.update({ id: c.id }, { moderationHold: reason });
    await this.audit.log(adminId, reason ? 'Paused challenge' : 'Unpaused challenge', c.title, reason ?? 'Review finished');
  }

  // ---------- escrow (read only; nobody can move escrowed funds) ----------

  /**
   * The money behind bought credits. Members buy them with naira (Paystack checkout or bank transfer)
   * or Stellar USDC, and can withdraw them as naira or USDC, so every bought credit is something the
   * company owes. Shows what's owed, what came in and went out, what's waiting to be paid, the naira
   * in Paystack (pays naira withdrawals), and the Stellar wallets: the treasury, which receives USDC
   * and pays USDC withdrawals, and the platform account. View only.
   */
  async treasury() {
    const wallet = this.chain.treasuryAddress;
    const platform = this.chain.platformAddress;
    const naira = ['rubies', 'paystack'];
    const [usdcBalance, native, platformUsdc, platformNative, paystackBalance, owedRow, active, cards, deposits, withdrawals, purchaseChecks] = await Promise.all([
      wallet ? this.chain.usdcBalance(wallet).catch(() => null) : Promise.resolve(null),
      wallet ? this.chain.nativeBalance(wallet).catch(() => null) : Promise.resolve(null),
      platform ? this.chain.usdcBalance(platform).catch(() => null) : Promise.resolve(null),
      platform ? this.chain.nativeBalance(platform).catch(() => null) : Promise.resolve(null),
      this.paystack.balance(),
      // Bought credits in members' balances: the most that could be withdrawn right now.
      this.creditRows.createQueryBuilder('e').select('COALESCE(SUM(e.amount), 0)', 'sum').where("e.bucket = 'bought'").getRawOne<{ sum: string }>(),
      this.challenges.findBy({ status: In(['open', 'live', 'settling']), currency: 'credits', creditPool: 'bought' }),
      this.purchaseRows.find({ where: { status: 'paid' }, order: { settledAt: 'DESC' } }),
      this.creditRows.manager.getRepository(Deposit).find({ order: { createdAt: 'DESC' } }),
      this.withdrawalRows.find({ where: { status: In(['requested', 'approved', 'sending', 'paid']) }, order: { createdAt: 'DESC' } }),
      this.purchaseRows.createQueryBuilder('p').select('p.status', 'status').addSelect('COUNT(*)', 'n').where("p.status IN ('pending', 'mismatch')").groupBy('p.status').getRawMany<{ status: string; n: string }>(),
    ]);
    // Bought credits staked in running challenges (and their sponsor pools): owed too, once they settle.
    const staked = active.length
      ? await this.participants
          .createQueryBuilder('p')
          .select('COALESCE(SUM(p.stake), 0)', 'sum')
          .where("p.challenge_id IN (:...ids) AND p.status IN ('active', 'completed', 'failed') AND p.settled = false", { ids: active.map((c) => c.id) })
          .getRawOne<{ sum: string }>()
      : { sum: '0' };
    const inBalances = BigInt(owedRow?.sum ?? '0');
    const inChallenges = BigInt(staked?.sum ?? '0') + active.reduce((s, c) => s + c.sponsorPool, 0n);

    const kobo = (n: bigint) => Number(n) / 100;
    const isNaira = (d: Deposit) => naira.includes(d.provider);
    const ngnIn = cards.filter((p) => p.currency === 'NGN');
    const ngnDeposits = deposits.filter(isNaira);
    const usdcDeposits = deposits.filter((d) => !isNaira(d));
    const sumOf = <T>(list: T[], f: (x: T) => bigint) => list.reduce((s, x) => s + f(x), 0n);
    const paid = withdrawals.filter((w) => w.status === 'paid');
    const waiting = withdrawals.filter((w) => w.status !== 'paid');
    const out = (list: Withdrawal[], cur: 'NGN' | 'USDC') => {
      const mine = list.filter((w) => w.currency === cur);
      const amount = sumOf(mine, (w) => w.payoutMinor);
      return { amount: cur === 'NGN' ? kobo(amount) : toUsd(amount), credits: toUsd(sumOf(mine, (w) => w.credits)), count: mine.length };
    };
    const usdcWaiting = sumOf(
      waiting.filter((w) => w.currency === 'USDC'),
      (w) => w.payoutMinor,
    );
    const ngnWaiting = sumOf(
      waiting.filter((w) => w.currency === 'NGN'),
      (w) => w.payoutMinor,
    );
    const ngnBalance = paystackBalance?.find((b) => b.currency === 'NGN')?.minor ?? null;

    const explorer = (a: string) => this.chain.explorerAddress(a);
    const recent = [
      ...cards.map((p) => ({ at: (p.settledAt ?? p.createdAt).toISOString(), kind: 'Credit purchase', detail: 'Paystack checkout', direction: 'in' as const, amount: p.currency === 'NGN' ? kobo(p.paidMinor ?? 0n) : toUsd(p.paidMinor ?? 0n), currency: p.currency, credits: toUsd(p.credits) })),
      ...deposits.map((d) => ({ at: d.createdAt.toISOString(), kind: 'Deposit', detail: isNaira(d) ? 'Bank transfer' : d.provider === 'stellar' ? 'USDC on Stellar' : `USDC (${d.provider})`, direction: 'in' as const, amount: isNaira(d) ? kobo(d.amountMinor) : toUsd(d.amountMinor), currency: isNaira(d) ? 'NGN' : 'USDC', credits: toUsd(d.credits) })),
      ...paid.map((w) => ({ at: (w.paidAt ?? w.createdAt).toISOString(), kind: 'Withdrawal paid', detail: w.currency === 'NGN' ? 'Bank transfer' : 'USDC on Stellar', direction: 'out' as const, amount: w.currency === 'NGN' ? kobo(w.payoutMinor) : toUsd(w.payoutMinor), currency: w.currency, credits: toUsd(w.credits) })),
    ]
      .sort((x, y) => y.at.localeCompare(x.at))
      .slice(0, 50);

    return {
      network: this.chain.network,
      /** Receives Stellar USDC for credits and pays USDC withdrawals. */
      wallet: wallet ? { address: wallet, explorer: explorer(wallet), usdc: usdcBalance === null ? null : toUsd(usdcBalance), native, coin: this.chain.kind === 'stellar' ? 'XLM' : 'SOL' } : null,
      /** The platform's own Stellar account: signs automatically and pays network fees. */
      platformWallet: platform ? { address: platform, explorer: explorer(platform), usdc: platformUsdc === null ? null : toUsd(platformUsdc), native: platformNative, coin: this.chain.kind === 'stellar' ? 'XLM' : 'SOL' } : null,
      /** Naira in the Paystack account, which pays naira withdrawals. Null when it couldn't be read. */
      naira: { paystack: ngnBalance === null ? null : Number(ngnBalance) / 100 },
      owed: { total: toUsd(inBalances + inChallenges), inBalances: toUsd(inBalances), inChallenges: toUsd(inChallenges) },
      received: {
        ngn: { amount: kobo(sumOf(ngnIn, (p) => p.paidMinor ?? 0n) + sumOf(ngnDeposits, (d) => d.amountMinor)), credits: toUsd(sumOf(ngnIn, (p) => p.credits) + sumOf(ngnDeposits, (d) => d.credits)), count: ngnIn.length + ngnDeposits.length },
        usdc: { amount: toUsd(sumOf(usdcDeposits, (d) => d.amountMinor)), credits: toUsd(sumOf(usdcDeposits, (d) => d.credits)), count: usdcDeposits.length },
      },
      withdrawn: { ngn: out(paid, 'NGN'), usdc: out(paid, 'USDC') },
      waiting: { ngn: out(waiting, 'NGN'), usdc: out(waiting, 'USDC') },
      checks: {
        purchasesPending: Number(purchaseChecks.find((r) => r.status === 'pending')?.n ?? 0),
        purchasesNeedingCheck: Number(purchaseChecks.find((r) => r.status === 'mismatch')?.n ?? 0),
        /** Whether the treasury's USDC covers the USDC withdrawals waiting; null if it couldn't be read. */
        usdcCoversWaiting: usdcBalance === null ? null : usdcBalance >= usdcWaiting,
        /** Whether Paystack's naira covers the naira withdrawals waiting; null if it couldn't be read. */
        ngnCoversWaiting: ngnBalance === null ? null : ngnBalance >= ngnWaiting,
      },
      recent,
    };
  }

  /**
   * Every way Stake-Sync earns, by stream. Challenges run on credits only, split by kind: bought
   * credits (paid for, so real income) and welcome credits (free play money). Each has joining fees
   * (counted at join, dropped if the challenge is cancelled) and the forfeits and fees its challenges
   * keep; withdrawal fees are bought credits. Card sales: what Paystack collected for credits, in its
   * own currency. Units are never added together.
   */
  async revenue() {
    const since30 = Date.now() - 30 * DAY;
    const months = Array.from({ length: 12 }, (_, i) => {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() - (11 - i));
      return { key: d.toISOString().slice(0, 7), label: d.toLocaleString('en', { month: 'short', year: 'numeric', timeZone: 'UTC' }) };
    });
    const monthOf = (d: Date | null | undefined) => d?.toISOString().slice(0, 7) ?? '';

    const [creditChallenges, cardRows, withdrawalFees, creditJoins] = await Promise.all([
      this.creditRows
        .createQueryBuilder('e')
        .innerJoin(Challenge, 'c', 'c.id = e.challenge_id')
        .select('c.id', 'id')
        .addSelect('c.slug', 'slug')
        .addSelect('c.title', 'title')
        .addSelect('c.settled_at', 'settledAt')
        .addSelect('c.credit_pool', 'pool')
        .addSelect(`COALESCE(-SUM(e.amount) FILTER (WHERE e.kind = 'join_fee'), 0)`, 'joinFees')
        .addSelect(`COALESCE(-SUM(e.amount) FILTER (WHERE e.kind = 'sponsor_fee'), 0)`, 'sponsorFees')
        .addSelect(`COALESCE(-SUM(e.amount) FILTER (WHERE e.kind = 'freeze_fee'), 0)`, 'freezeFees')
        .addSelect(`(SELECT COALESCE(SUM(LEAST(p.leave_fee, p.stake)), 0) FROM participants p WHERE p.challenge_id = c.id AND p.left_at IS NOT NULL)`, 'leaveFees')
        .addSelect(`BOOL_OR(c.participant_limit = 2 AND c.privacy = 'private')`, 'duel')
        .addSelect('COALESCE(-SUM(e.amount), 0)', 'net')
        .where("c.status = 'ended' AND c.currency = 'credits'")
        .groupBy('c.id')
        .getRawMany<{ id: string; slug: string; title: string; settledAt: Date | null; pool: CreditBucket | null; joinFees: string; sponsorFees: string; freezeFees: string; leaveFees: string; duel: boolean | null; net: string }>(),
      // The three below are summed in Postgres, never loaded row by row. Rows older than 31 days are
      // bucketed by UTC day (enough for the monthly chart); newer ones stay exact for the 30-day total.
      this.purchaseRows.query(
        `SELECT ${BUCKET('p.settled_at')} AS at, p.currency, COALESCE(SUM(p.paid_minor), 0) AS paid, COUNT(*)::int AS n
         FROM purchases p WHERE p.status = 'paid' GROUP BY 1, 2`,
      ) as Promise<{ at: Date | null; currency: string; paid: string; n: number }[]>,
      // Only paid withdrawals earn their fee: a rejected, cancelled or reversed one returns it.
      this.withdrawalRows.query(
        `SELECT ${BUCKET('w.paid_at')} AS at, SUM(w.fee) AS fee FROM withdrawals w WHERE w.status = 'paid' AND w.fee > 0 GROUP BY 1`,
      ) as Promise<{ at: Date | null; fee: string }[]>,
      // Credit joining fees count as revenue the moment someone joins. A cancelled challenge refunds
      // them, so its fees drop out again.
      this.creditRows.query(
        `SELECT ${BUCKET('e.created_at')} AS at, COALESCE(c.credit_pool, 'welcome') AS pool, -SUM(e.amount) AS fee
         FROM credit_entries e JOIN challenges c ON c.id = e.challenge_id
         WHERE e.kind = 'join_fee' AND c.currency = 'credits' AND c.status <> 'cancelled'
         GROUP BY 1, 2`,
      ) as Promise<{ at: Date; pool: CreditBucket; fee: string }[]>,
    ]);

    type Item = { at: Date | null; pool: CreditBucket; join: bigint; kept: bigint; duel: bigint; sponsor: bigint; leave: bigint; freeze: bigint };
    // A credit challenge's net is everything members and sponsors paid in and didn't get back. Split it
    // into joining fees, organization sponsor fees, and the rest: the 20% winner fee on a 1-on-1, or
    // the platform's share of forfeits on a group challenge.
    const joinFees = creditJoins.map((r) => ({ at: new Date(r.at), pool: r.pool, fee: BigInt(r.fee) }));
    const cards = cardRows.map((r) => ({ at: r.at ? new Date(r.at) : null, currency: r.currency, paid: BigInt(r.paid), n: Number(r.n) }));
    const paidWithdrawals = withdrawalFees.map((r) => ({ at: r.at ? new Date(r.at) : null, fee: BigInt(r.fee) }));
    const credit: Item[] = creditChallenges.map((r) => {
      const net = BigInt(r.net);
      const join = BigInt(r.joinFees);
      const sponsor = BigInt(r.sponsorFees);
      const freeze = BigInt(r.freezeFees);
      const leave = BigInt(r.leaveFees);
      const rest = net - join - sponsor - freeze - leave > 0n ? net - join - sponsor - freeze - leave : 0n;
      return { at: r.settledAt ? new Date(r.settledAt) : null, pool: r.pool ?? 'welcome', join, sponsor, leave, freeze, kept: r.duel ? 0n : rest, duel: r.duel ? rest : 0n };
    });
    const sum = <T>(list: T[], f: (x: T) => bigint, recent = false, at: (x: T) => Date | null = () => null) =>
      list.filter((x) => !recent || (at(x)?.getTime() ?? 0) > since30).reduce((s, x) => s + f(x), 0n);
    const itemAt = (x: Item) => x.at;
    const joinAt = (j: (typeof joinFees)[number]) => j.at;
    const cardAt = (p: (typeof cards)[number]) => p.at;
    const paidAt = (w: (typeof paidWithdrawals)[number]) => w.at;
    const major = (minor: bigint) => Number(minor) / 100;

    // Each stream: the rows it counts, when each row happened, and what it earned. The monthly series
    // and the all-time and 30-day totals all come from the same definition.
    type Def = { key: string; label: string; unit: string; note: string; rows: { at: Date | null; amount: bigint }[]; money?: (n: bigint) => number; count?: number };
    const asRows = <T>(list: T[], at: (x: T) => Date | null, f: (x: T) => bigint) => list.map((x) => ({ at: at(x), amount: f(x) }));
    // Bought credits were paid for, so what they keep is real income. Welcome credits are free play
    // money: what welcome challenges keep is tracked apart and never mixed in.
    const pools: { unit: CreditBucket; what: string }[] = [
      { unit: 'bought', what: 'bought-credit' },
      { unit: 'welcome', what: 'welcome-credit' },
    ];
    const currencies = [...new Set(cards.map((p) => p.currency))];
    const defs: Def[] = [
      ...pools.flatMap(({ unit, what }) => {
        const cr = credit.filter((x) => x.pool === unit);
        const jf = joinFees.filter((j) => j.pool === unit);
        return [
          { key: `${unit}_join`, label: 'Joining fees', unit, note: `The 2% fee on top of every ${what} stake, counted when someone joins. Taken off again if the challenge is cancelled.`, rows: asRows(jf, joinAt, (j) => j.fee) },
          { key: `${unit}_forfeit`, label: 'Share of forfeits', unit, note: `The platform share of ${what} stakes lost by people who missed, plus forfeits nobody won.`, rows: asRows(cr, itemAt, (x) => x.kept) },
          { key: `${unit}_duel`, label: '1-on-1 winner fee', unit, note: 'The 20% kept from what a 1-on-1 winner takes from the other person (not from their own stake).', rows: asRows(cr, itemAt, (x) => x.duel) },
          { key: `${unit}_sponsor`, label: 'Sponsor fees', unit, note: 'The fee organizations pay on top of a credit sponsor pool.', rows: asRows(cr, itemAt, (x) => x.sponsor) },
          { key: `${unit}_leave`, label: 'Early-leave fees', unit, note: 'The share of a leaver’s stake kept before forfeits are split, when they leave a group challenge after it started.', rows: asRows(cr, itemAt, (x) => x.leave) },
          { key: `${unit}_freeze`, label: 'Freeze fees', unit, note: 'The fee charged when a member uses their freeze.', rows: asRows(cr, itemAt, (x) => x.freeze) },
        ];
      }),
      // Only bought credits can be withdrawn, so withdrawal fees are always bought credits.
      { key: 'bought_withdrawal', label: 'Withdrawal fees', unit: 'bought', note: 'The fee kept from each paid withdrawal (1.5%, at least 0.50 credits by default).', rows: asRows(paidWithdrawals, paidAt, (w) => w.fee) },
      ...currencies.map((cur) => {
        const mine = cards.filter((p) => p.currency === cur);
        const count = mine.reduce((n, p) => n + p.n, 0);
        return {
          key: `card_${cur.toLowerCase()}`,
          label: 'Credit sales (card, transfer, USSD)',
          unit: cur,
          note: `Collected by Paystack for ${count} purchase${count === 1 ? '' : 's'}. Paystack holds the money until it settles to the company bank account.`,
          rows: asRows(mine, cardAt, (p) => p.paid),
          money: major,
          count,
        };
      }),
    ];
    const streams = defs.map((d) => {
      const money = d.money ?? toUsd;
      return {
        key: d.key,
        label: d.label,
        unit: d.unit,
        note: d.note,
        allTime: money(sum(d.rows, (r) => r.amount)),
        last30: money(sum(d.rows, (r) => r.amount, true, (r) => r.at)),
        ...(d.count !== undefined ? { count: d.count } : {}),
      };
    });
    const monthly = months.map((m) => ({
      month: m.label,
      values: Object.fromEntries(defs.map((d) => [d.key, (d.money ?? toUsd)(sum(d.rows.filter((r) => monthOf(r.at) === m.key), (r) => r.amount))])),
    }));


    const total = (unit: string, key: 'allTime' | 'last30') => streams.filter((x) => x.unit === unit).reduce((n, x) => n + x[key], 0);
    return {
      totals: ['bought', 'welcome', ...currencies].map((unit) => ({ unit, allTime: total(unit, 'allTime'), last30: total(unit, 'last30') })),
      streams,
      monthly,
      currencies,
    };
  }

  /** Every credit movement (the credit ledger), newest first, one page at a time. Filters: kind, bucket, member handle. */
  async creditHistory(opts: { kind?: string; bucket?: string; user?: string; cursor?: string; limit?: unknown } = {}) {
    const q = this.creditRows.createQueryBuilder('e').where('TRUE');
    if (opts.kind && /^[a-z_]{2,12}$/.test(opts.kind)) q.andWhere('e.kind = :kind', { kind: opts.kind });
    if (opts.bucket === 'bought' || opts.bucket === 'welcome') q.andWhere('e.bucket = :bucket', { bucket: opts.bucket });
    if (opts.user) {
      const u = await this.users.findOne({ where: { handle: opts.user.replace(/^@/, '').toLowerCase() }, select: { id: true } });
      if (!u) return { items: [], next: null };
      q.andWhere('e.user_id = :uid', { uid: u.id });
    }
    const { rows: page, next } = await keysetPage(q, { key: 'e.created_at', id: 'e.id', cursor: opts.cursor, limit: opts.limit, fallback: 25 });
    const challengeIds = [...new Set(page.map((r) => r.challengeId).filter((x): x is string => Boolean(x)))];
    const [users, challenges] = await Promise.all([
      page.length ? this.users.find({ where: { id: In([...new Set(page.map((r) => r.userId))]) }, select: { id: true, name: true, handle: true, hue: true } }) : [],
      challengeIds.length ? this.challenges.find({ where: { id: In(challengeIds) }, select: { id: true, title: true, slug: true } }) : [],
    ]);
    return {
      items: page.map((r) => {
        const u = users.find((x) => x.id === r.userId);
        const c = challenges.find((x) => x.id === r.challengeId);
        return {
          id: r.id,
          at: r.createdAt.toISOString(),
          kind: r.kind,
          bucket: r.bucket,
          amount: toUsd(r.amount),
          ref: r.ref,
          user: u ? { name: u.name, handle: u.handle, hue: u.hue } : null,
          challenge: c ? { title: c.title, slug: c.slug } : null,
        };
      }),
      next,
    };
  }

  /**
   * The revenue feed ("Latest"), newest first, one page at a time. Each source is limited and
   * ordered in its own branch (index-backed), so a page costs the same however much history exists.
   * The cursor is the last row's (time, source, id).
   */
  async revenueActivity(opts: { unit?: string; cursor?: string; limit?: number } = {}) {
    const limit = Math.min(50, Math.max(1, opts.limit ?? 25));
    const [cAt, cSource, cId] = opts.cursor ? Buffer.from(opts.cursor, 'base64url').toString().split('|') : [];
    const cursorOk = Boolean(cAt && cSource && cId && !Number.isNaN(Date.parse(cAt)));
    // $1 limit, then $2-$4 the cursor (when there is one), then the unit.
    const params: unknown[] = cursorOk ? [limit + 1, cAt, cSource, cId] : [limit + 1];
    const after = (at: string, source: string, id: string) => (cursorOk ? `(${at}, '${source}'::text, ${id}::text) < ($2::timestamptz, $3::text, $4::text)` : 'TRUE');
    const unit = opts.unit && opts.unit !== 'all' ? opts.unit : null;
    const unitIdx = unit ? params.push(unit) : 0;
    const unitIs = (expr: string) => (unit ? `${expr} = $${unitIdx}` : 'TRUE');
    const branches: string[] = [];
    if (!unit || unit === 'bought' || unit === 'welcome') {
      branches.push(`(SELECT 'join' AS source, e.id::text AS id, e.created_at AS at, COALESCE(c.credit_pool, 'welcome') AS unit, -e.amount AS amount
         FROM credit_entries e JOIN challenges c ON c.id = e.challenge_id
         WHERE e.kind = 'join_fee' AND c.currency = 'credits' AND c.status <> 'cancelled' AND e.amount < 0
           AND ${unitIs("COALESCE(c.credit_pool, 'welcome')")} AND ${after('e.created_at', 'join', 'e.id')}
         ORDER BY e.created_at DESC, e.id DESC LIMIT $1)`);
      branches.push(`(SELECT 'settle' AS source, c.id::text AS id, COALESCE(c.settled_at, c.updated_at) AS at, COALESCE(c.credit_pool, 'welcome') AS unit,
           -SUM(e.amount) FILTER (WHERE e.kind <> 'join_fee') AS amount
         FROM challenges c JOIN credit_entries e ON e.challenge_id = c.id
         WHERE c.status = 'ended' AND c.currency = 'credits'
           AND ${unitIs("COALESCE(c.credit_pool, 'welcome')")} AND ${after('COALESCE(c.settled_at, c.updated_at)', 'settle', 'c.id')}
         GROUP BY c.id HAVING -SUM(e.amount) FILTER (WHERE e.kind <> 'join_fee') > 0
         ORDER BY 3 DESC, 2 DESC LIMIT $1)`);
    }
    if (!unit || unit === 'bought') {
      branches.push(`(SELECT 'withdrawal' AS source, w.id::text AS id, COALESCE(w.paid_at, w.updated_at) AS at, 'bought' AS unit, w.fee AS amount
         FROM withdrawals w WHERE w.status = 'paid' AND w.fee > 0 AND ${after('COALESCE(w.paid_at, w.updated_at)', 'withdrawal', 'w.id')}
         ORDER BY 3 DESC, 2 DESC LIMIT $1)`);
    }
    if (unit !== 'bought' && unit !== 'welcome') {
      branches.push(`(SELECT 'purchase' AS source, p.id::text AS id, COALESCE(p.settled_at, p.created_at) AS at, p.currency AS unit, p.paid_minor AS amount
         FROM purchases p WHERE p.status = 'paid' AND p.paid_minor > 0 AND ${unitIs('p.currency')} AND ${after('COALESCE(p.settled_at, p.created_at)', 'purchase', 'p.id')}
         ORDER BY 3 DESC, 2 DESC LIMIT $1)`);
    }
    if (!branches.length) return { items: [], next: null };
    type Row = { source: 'join' | 'settle' | 'withdrawal' | 'purchase'; id: string; at: Date; unit: string; amount: string };
    const rows: (Row & { at_text: string })[] = await this.creditRows.query(
      `SELECT x.*, ${stampSql('x.at')} AS at_text FROM (${branches.join(' UNION ALL ')}) x ORDER BY at DESC, source DESC, id DESC LIMIT $1`,
      params,
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    // Exact Postgres time (microseconds) so rows in the same millisecond are never skipped.
    const next = rows.length > limit && last ? Buffer.from(`${last.at_text}|${last.source}|${last.id}`).toString('base64url') : null;

    // Details for just this page.
    const ids = (s: Row['source']) => page.filter((r) => r.source === s).map((r) => r.id);
    const [joins, settled, withdrawals, purchases] = await Promise.all([
      ids('join').length ? this.creditRows.findBy({ id: In(ids('join')) }) : [],
      ids('settle').length ? this.challenges.findBy({ id: In(ids('settle')) }) : [],
      ids('withdrawal').length ? this.withdrawalRows.findBy({ id: In(ids('withdrawal')) }) : [],
      ids('purchase').length ? this.purchaseRows.findBy({ id: In(ids('purchase')) }) : [],
    ]);
    const challengeIds = [...new Set([...joins.map((j) => j.challengeId).filter((x): x is string => Boolean(x)), ...settled.map((c) => c.id)])];
    const [challenges, users, stakes, counts] = await Promise.all([
      challengeIds.length ? this.challenges.find({ where: { id: In(challengeIds) }, select: { id: true, title: true, slug: true, creditPool: true, settledAt: true } }) : [],
      this.users.find({ where: { id: In([...new Set([...joins, ...withdrawals, ...purchases].map((x) => x.userId))].concat('00000000-0000-0000-0000-000000000000')) }, select: { id: true, name: true, handle: true } }),
      joins.length ? this.participants.find({ where: { challengeId: In(joins.map((j) => j.challengeId!)), userId: In(joins.map((j) => j.userId)) }, select: { id: true, challengeId: true, userId: true, stake: true, status: true } }) : [],
      settled.length
        ? (this.participants
            .createQueryBuilder('p')
            .select('p.challenge_id', 'challengeId')
            .addSelect('COUNT(*)::int', 'n')
            .addSelect("COUNT(*) FILTER (WHERE p.status = 'completed')::int", 'won')
            .addSelect('COALESCE(SUM(p.stake), 0)', 'staked')
            .where('p.challenge_id IN (:...ids)', { ids: settled.map((c) => c.id) })
            .groupBy('p.challenge_id')
            .getRawMany<{ challengeId: string; n: number; won: number; staked: string }>())
        : [],
    ]);
    const userOf = (id: string) => {
      const u = users.find((x) => x.id === id);
      return u ? { name: u.name, handle: u.handle } : null;
    };
    const challengeOf = (id: string | null) => {
      const c = challenges.find((x) => x.id === id);
      return c ? { title: c.title, slug: c.slug, href: `/challenges?c=${c.slug}` } : null;
    };
    const mask = (n: string | null | undefined) => (n ? `•••• ${n.slice(-4)}` : null);

    const items = page.map((r) => {
      const base = { id: `${r.source}:${r.id}`, at: new Date(r.at).toISOString(), unit: r.unit };
      if (r.source === 'join') {
        const j = joins.find((x) => x.id === r.id);
        const c = challengeOf(j?.challengeId ?? null);
        const part = stakes.find((p) => p.challengeId === j?.challengeId && p.userId === j?.userId);
        return {
          ...base,
          kind: 'Joining fee',
          title: c?.title ?? 'Challenge',
          href: c?.href ?? null,
          amount: toUsd(BigInt(r.amount)),
          details: { source: 'join' as const, member: j ? userOf(j.userId) : null, challenge: c, stake: part ? toUsd(part.stake) : null, participantStatus: part?.status ?? null, ref: j?.ref ?? null },
        };
      }
      if (r.source === 'settle') {
        const c = challenges.find((x) => x.id === r.id);
        const n = counts.find((x) => x.challengeId === r.id);
        return {
          ...base,
          kind: 'Challenge settled',
          title: c?.title ?? 'Challenge',
          href: c ? `/challenges?c=${c.slug}` : null,
          amount: toUsd(BigInt(r.amount)),
          details: { source: 'settle' as const, challenge: challengeOf(r.id), settledAt: c?.settledAt?.toISOString() ?? null, participants: n?.n ?? null, completed: n?.won ?? null, staked: n ? toUsd(BigInt(n.staked)) : null },
        };
      }
      if (r.source === 'withdrawal') {
        const w = withdrawals.find((x) => x.id === r.id);
        return {
          ...base,
          kind: 'Withdrawal fee',
          title: `${w?.currency ?? ''} withdrawal`.trim(),
          href: null,
          amount: toUsd(BigInt(r.amount)),
          details: {
            source: 'withdrawal' as const,
            member: w ? userOf(w.userId) : null,
            currency: w?.currency ?? null,
            credits: w ? toUsd(w.credits) : null,
            fee: w ? toUsd(w.fee) : null,
            payout: w ? Number(w.payoutMinor) / (w.currency === 'NGN' ? 100 : Number(USDC)) : null,
            rate: w?.rate ?? null,
            to: w ? (w.destination.bankName ? `${w.destination.bankName} ${mask(w.destination.accountNumber) ?? ''}`.trim() : w.destination.address ? `${w.destination.address.slice(0, 6)}…${w.destination.address.slice(-4)}` : null) : null,
            payoutRef: w?.payoutRef ?? null,
            requested: w?.createdAt.toISOString() ?? null,
            paidAt: w?.paidAt?.toISOString() ?? null,
          },
        };
      }
      const p = purchases.find((x) => x.id === r.id);
      return {
        ...base,
        kind: 'Credit purchase',
        title: p ? plural(toUsd(p.credits), 'credit') : 'Credits',
        href: null,
        amount: Number(r.amount) / 100,
        details: {
          source: 'purchase' as const,
          member: p ? userOf(p.userId) : null,
          credits: p ? toUsd(p.credits) : null,
          charged: p ? Number(p.amountMinor) / 100 : null,
          paid: p?.paidMinor != null ? Number(p.paidMinor) / 100 : null,
          currency: p?.currency ?? null,
          reference: p?.reference ?? null,
          started: p?.createdAt.toISOString() ?? null,
          paidAt: p?.settledAt?.toISOString() ?? null,
        },
      };
    });
    return { items, next };
  }

  /**
   * Credit challenges and where each one is in settlement: running, in its dispute window, waiting
   * on something (and what), ready, or settled in the last 14 days. Settlement itself runs every
   * minute (LifecycleService); this only reports. Amounts are credits (1 credit = $0.10).
   */
  async creditSettlements() {
    const recent = new Date(Date.now() - 14 * DAY);
    const list = await this.challenges
      .createQueryBuilder('c')
      .where("c.currency = 'credits'")
      .andWhere(new Brackets((w) => w.where("c.status IN ('open', 'live', 'settling')").orWhere("c.status IN ('ended', 'cancelled') AND c.updated_at > :recent", { recent })))
      .orderBy('c.ends_at', 'ASC')
      .take(300)
      .getMany();
    const now = new Date();
    const rows = await Promise.all(
      list.map(async (c) => {
        const parts = await this.participants.findBy({ challengeId: c.id, status: In(['active', 'completed', 'failed', 'refunded']) });
        const inPot = parts.filter((p) => p.status !== 'refunded');
        const unsettled = inPot.filter((p) => !p.settled);
        const openDisputes = await this.disputes.countBy({ challengeId: c.id, status: In(['new', 'in_review', 'waiting_on_user']) });
        const pendingDays = await this.verifications.countBy({ challengeId: c.id, state: In(['pending', 'unavailable', 'disputed']) });
        // Active members still missing a final result for some day (what the settlement run waits for).
        const decided = await this.verifications
          .createQueryBuilder('v')
          .select('v.participant_id', 'pid')
          .addSelect('COUNT(*)::int', 'n')
          .where("v.challenge_id = :id AND v.state IN ('verified', 'failed', 'excused')", { id: c.id })
          .andWhere(c.mode === 'count' ? 'v.period = :last' : '1=1', { last: c.periodCount - 1 })
          .groupBy('v.participant_id')
          .getRawMany<{ pid: string; n: number }>();
        const done = new Map(decided.map((d) => [d.pid, d.n]));
        const missingResults = parts
          .filter((p) => p.status === 'active')
          .filter((p) => {
            if (c.mode === 'count') return (done.get(p.id) ?? 0) < 1;
            const frozen = p.freezeFrom === null ? 0 : Math.max(0, Math.min(c.freezePeriods, c.periodCount - p.freezeFrom));
            return (done.get(p.id) ?? 0) < c.periodCount - frozen;
          }).length;
        const settleAt = settleAfter(c);
        const waiting = [
          openDisputes ? plural(openDisputes, 'open dispute') : null,
          pendingDays ? `${plural(pendingDays, 'day')} still being checked` : null,
          missingResults ? `${plural(missingResults, 'member')} missing a day’s result` : null,
        ].filter((x): x is string => Boolean(x));
        const stage =
          c.status === 'cancelled'
            ? 'Cancelled'
            : c.status === 'ended'
              ? 'Settled'
              : c.status !== 'settling'
                ? 'Running'
                : now < settleAt
                  ? 'Dispute window'
                  : waiting.length
                    ? 'Waiting'
                    : 'Ready to settle';
        const finishers = inPot.filter((p) => p.completed).length;
        const forfeited = inPot.filter((p) => p.settled).reduce((s, p) => s + (p.completed ? p.penalty : p.stake), 0n);
        return {
          id: c.slug,
          title: c.title,
          kind: c.creditPool,
          stage,
          endsAt: c.endsAt.toISOString(),
          settleAt: settleAt.toISOString(),
          settledAt: c.settledAt?.toISOString() ?? null,
          people: inPot.length,
          /** Credits locked right now: unsettled stakes plus the pool until it's paid out or returned. */
          held: toUsd(unsettled.reduce((s, p) => s + p.stake, 0n) + (c.status === 'ended' || c.status === 'cancelled' ? 0n : c.sponsorPool)),
          stakes: toUsd(inPot.reduce((s, p) => s + p.stake, 0n)),
          joinFees: toUsd(inPot.reduce((s, p) => s + p.joinFee, 0n)),
          pool: toUsd(c.sponsorPool),
          waiting,
          result:
            c.status === 'ended'
              ? { finishers, returned: toUsd(inPot.filter((p) => p.completed).reduce((s, p) => s + p.stake - p.penalty, 0n)), rewardEach: toUsd(c.rewardPerFinisher ?? 0n), forfeited: toUsd(forfeited) }
              : null,
        };
      }),
    );
    const sum = (kind: 'bought' | 'welcome', f: (r: (typeof rows)[number]) => number) => rows.filter((r) => r.kind === kind).reduce((s, r) => s + f(r), 0);
    const signals = await this.signals.find({ where: { kind: In(['shared_funding', 'duplicate_proof', 'rapid_join_claim']), createdAt: MoreThan(new Date(Date.now() - 7 * DAY)) }, order: { createdAt: 'DESC' }, take: 50 });
    const bigPools = await this.creditRows.find({ where: { kind: 'sponsored', createdAt: MoreThan(new Date(Date.now() - 7 * DAY)) }, order: { createdAt: 'DESC' }, take: 100 });
    return {
      totals: {
        heldBought: sum('bought', (r) => r.held),
        heldWelcome: sum('welcome', (r) => r.held),
        pools: sum('bought', (r) => (r.stage === 'Settled' || r.stage === 'Cancelled' ? 0 : r.pool)),
        ready: rows.filter((r) => r.stage === 'Ready to settle').length,
        waiting: rows.filter((r) => r.stage === 'Waiting').length,
      },
      challenges: rows,
      alerts: [
        ...signals.map((a) => ({ id: a.id, at: a.createdAt.toISOString(), kind: a.kind.replace(/_/g, ' '), detail: a.detail, severity: a.weight >= 30 ? 'High' : a.weight >= 15 ? 'Medium' : 'Low' })),
        ...bigPools
          .filter((e) => -e.amount >= 1000n * USDC)
          .map((e) => ({ id: e.id, at: e.createdAt.toISOString(), kind: 'Large sponsorship', detail: `${toUsd(-e.amount).toLocaleString('en')} bought credits added to a sponsor pool`, severity: 'Low' })),
      ].sort((a, b) => b.at.localeCompare(a.at)),
    };
  }

  async escrow() {
    const list = (await this.challenges.find({ where: { onChain: true, status: In(['open', 'live', 'settling', 'ended', 'cancelled']), vaultPda: Not(IsNull()) }, order: { startsAt: 'DESC' }, take: 100 })).filter(
      (c) => this.chain.ownsRef(c.challengePda!),
    );
    const challenges = await Promise.all(
      list.map(async (c) => {
        const parts = await this.participants.findBy({ challengeId: c.id, status: In(['active', 'completed', 'failed', 'refunded']) });
        const owedStakes = parts.filter((p) => !p.claimed).reduce((s, p) => s + (p.settled ? p.claimable : p.stake), 0n);
        const expected = c.status === 'ended' ? owedStakes : owedStakes + c.sponsorPool;
        const onChain = await this.chain.escrowBalance(c.challengePda!, c.vaultPda!);
        const openDisputes = await this.disputes.countBy({ challengeId: c.id, status: In(['new', 'in_review', 'waiting_on_user']) });
        const finishers = parts.filter((p) => p.completed).length;
        const settlement =
          c.status === 'ended' || c.status === 'cancelled' ? 'Settled' : openDisputes ? 'Waiting for disputes' : c.status === 'settling' && new Date() >= settleAfter(c) ? 'Ready to settle' : null;
        return {
          id: c.slug,
          title: c.title,
          vault: c.vaultPda,
          onChain: onChain === null ? null : toUsd(onChain),
          expected: toUsd(expected),
          matches: onChain === null ? null : c.status === 'ended' ? onChain >= expected : onChain === expected,
          settlement: settlement
            ? {
                status: settlement,
                finishers,
                returned: toUsd(parts.filter((p) => p.completed).reduce((s, p) => s + p.stake - p.penalty, 0n)),
                rewards: toUsd(c.sponsorPool),
                forfeited: toUsd(parts.filter((p) => p.settled).reduce((s, p) => s + (p.completed ? p.penalty : p.stake), 0n)),
                checks: [
                  openDisputes ? `${openDisputes} open dispute${openDisputes === 1 ? '' : 's'}` : 'No open disputes',
                  onChain === null ? 'Vault balance unavailable' : onChain === expected || c.status === 'ended' ? 'Totals match escrow balance' : 'Escrow balance differs from records: investigate',
                ],
              }
            : null,
        };
      }),
    );
    const alerts = await this.signals.find({ where: { kind: In(['shared_funding', 'duplicate_proof', 'rapid_join_claim']), createdAt: MoreThan(new Date(Date.now() - 7 * DAY)) }, order: { createdAt: 'DESC' }, take: 50 });
    const large = await this.ledger.find({ where: { kind: 'sponsored', createdAt: MoreThan(new Date(Date.now() - 7 * DAY)) }, order: { createdAt: 'DESC' }, take: 50 });
    return {
      challenges,
      alerts: [
        ...alerts.map((a) => ({ id: a.id, at: a.createdAt.toISOString(), kind: a.kind.replace(/_/g, ' '), detail: a.detail, amount: 0, severity: a.weight >= 30 ? 'High' : a.weight >= 15 ? 'Medium' : 'Low', signature: null })),
        ...large.filter((l) => -l.amount >= 1000n * USDC).map((l) => ({ id: l.id, at: l.createdAt.toISOString(), kind: 'Large sponsor deposit', detail: `${toUsd(-l.amount)} USDC sponsored`, amount: toUsd(-l.amount), severity: 'Low', signature: l.signature })),
      ].sort((a, b) => b.at.localeCompare(a.at)),
      program: { id: this.chain.contractId, cluster: this.chain.network, chain: this.chain.kind, adminCanWithdraw: false },
    };
  }

  // ---------- audit, team, settings ----------

  /**
   * What members did, newest first, built from the records themselves (nothing extra is written):
   * challenges created, joins, credit purchases, sponsorships and withdrawal requests. Complements
   * the audit log, which records admin actions. Pass `before` (an ISO time) for older entries.
   */
  async activity(before?: string) {
    const take = 100;
    const until = before ? new Date(before) : new Date(Date.now() + 60_000);
    const [created, joined, credits] = await Promise.all([
      this.challenges.find({ where: { createdAt: LessThan(until) }, order: { createdAt: 'DESC' }, take }),
      this.participants.find({ where: { createdAt: LessThan(until), status: Not('pending') }, order: { createdAt: 'DESC' }, take, relations: { challenge: true } }),
      this.creditRows.find({ where: { createdAt: LessThan(until), kind: In(['purchase', 'sponsored', 'cashout']) }, order: { createdAt: 'DESC' }, take }),
    ]);
    const challengeIds = [...new Set(credits.map((e) => e.challengeId).filter((x): x is string => Boolean(x)))];
    const userIds = [...new Set([...created.map((c) => c.creatorId), ...joined.map((p) => p.userId), ...credits.map((e) => e.userId)])];
    const [people, titles] = await Promise.all([
      userIds.length ? this.users.findBy({ id: In(userIds) }) : [],
      challengeIds.length ? this.challenges.findBy({ id: In(challengeIds) }) : [],
    ]);
    const who = (id: string) => {
      const u = people.find((x) => x.id === id);
      return u ? (u.handle ? `${u.name} (@${u.handle})` : u.name) : 'Unknown';
    };
    const kindOf = (c: Pick<Challenge, 'currency' | 'creditPool'>) => (c.currency === 'credits' ? `${c.creditPool} credits` : 'USDC');
    const amount = (units: bigint) => toUsd(units < 0n ? -units : units).toLocaleString('en', { maximumFractionDigits: 2 });
    const rows = [
      ...created.map((c) => ({
        id: `c:${c.id}`,
        at: c.createdAt.toISOString(),
        who: who(c.creatorId),
        action: 'Created challenge',
        target: c.title,
        detail: c.stakeMode === 'none' ? 'No stake' : `${amount(c.stakeMin)}${c.stakeMax !== c.stakeMin ? `–${amount(c.stakeMax)}` : ''} ${kindOf(c)}${c.sponsorPool > 0n ? `, ${amount(c.sponsorPool)} pool` : ''}`,
        kind: 'challenge' as const,
      })),
      ...joined.map((p) => ({
        id: `p:${p.id}`,
        at: p.createdAt.toISOString(),
        who: who(p.userId),
        action: 'Joined challenge',
        target: p.challenge?.title ?? '',
        detail: p.stake > 0n ? `${amount(p.stake)} ${p.challenge ? kindOf(p.challenge) : 'credits'} staked` : 'No stake',
        kind: 'join' as const,
      })),
      ...credits.map((e) => ({
        id: `e:${e.id}`,
        at: e.createdAt.toISOString(),
        who: who(e.userId),
        action: e.kind === 'purchase' ? 'Bought credits' : e.kind === 'sponsored' ? 'Sponsored a pool' : 'Asked to withdraw',
        target: e.challengeId ? (titles.find((c) => c.id === e.challengeId)?.title ?? '') : '',
        detail: `${amount(e.amount)} ${e.bucket} credits`,
        kind: 'money' as const,
      })),
    ]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 150);
    return rows;
  }

  async auditLog(q?: string, opts: { cursor?: string; limit?: unknown } = {}) {
    const qb = this.auditRows.createQueryBuilder('a').where('TRUE');
    if (q) qb.andWhere(new Brackets((w) => w.where('a.action ILIKE :q', { q: `%${q}%` }).orWhere('a.target ILIKE :q').orWhere('a.actor_name ILIKE :q').orWhere('a.reason ILIKE :q')));
    const { rows, next } = await keysetPage(qb, { key: 'a.created_at', id: 'a.id', ...opts });
    const items = rows.map((a) => ({ id: a.id, at: a.createdAt.toISOString(), actor: a.actorName, action: a.action, target: a.target, reason: a.reason }));
    return { items, next };
  }

  async team() {
    const rows = await this.users.find({ where: { adminRole: Not(IsNull()) }, order: { createdAt: 'ASC' } });
    return rows.map((u) => ({ id: u.id, person: person(u), email: u.email, role: u.adminRole, twoFactor: u.totpEnabled, lastActive: u.lastActiveAt?.toISOString() ?? null }));
  }

  async setRole(adminId: string, email: string, role: AdminRole | null, reason: string) {
    const actor = await this.users.findOne({ where: { id: adminId }, select: { id: true, adminRole: true } });
    if (actor?.adminRole !== 'Super admin') throw forbidden('Only a super admin can manage admin roles.');
    if (role && !(ADMIN_ROLES as readonly string[]).includes(role)) throw new AppError('invalid_role', 'Choose a valid role.');
    const u = await this.users.findOneBy({ email: email.toLowerCase() });
    if (!u) throw new AppError('no_account', 'That person needs a Stake-Sync account first. Ask them to sign up with this email.', HttpStatus.NOT_FOUND);
    if (u.id === adminId) throw forbidden('You can’t change your own role.');
    if (u.adminRole === 'Super admin' && role !== 'Super admin' && (await this.users.countBy({ adminRole: 'Super admin' })) <= 1) throw conflict('last_super_admin', 'There must be at least one super admin.');
    await this.users.update({ id: u.id }, { adminRole: role });
    await this.audit.log(adminId, role ? `Set admin role: ${role}` : 'Removed admin access', u.email ?? u.handle, reason);
  }

  async platformSettings() {
    return {
      structures: await this.settings.structures(),
      fees: await this.settings.fees(),
      banner: await this.settings.get<string | null>('banner'),
      limits: await this.settings.limits(),
    };
  }

  async setBanner(adminId: string, text: string | null) {
    await this.settings.set('banner', text, adminId);
    await this.audit.log(adminId, text ? 'Published banner' : 'Removed banner', 'App banner', text ?? '');
  }

  async setLimits(adminId: string, limits: Record<string, number>, reason: string) {
    const current = await this.settings.limits();
    await this.settings.set('limits', { ...current, ...limits }, adminId);
    await this.audit.log(adminId, 'Changed limits', 'Platform limits', reason, limits);
  }
}
