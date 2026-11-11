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
import { CreditEntry, LedgerEntry, Purchase, SponsorContribution, Withdrawal } from '../payments/entities/payment.entities.js';
import { EscrowChain } from '../payments/chain/escrow-chain.js';
import { RiskFlag, RiskSignal } from '../risk/entities/risk.entities.js';
import { RiskService } from '../risk/risk.service.js';
import { ConnectedAccount, User, Wallet } from '../users/entities/user.entities.js';
import { Verification } from '../verification/entities/verification.entities.js';
import { AuditEntry } from './entities/admin.entities.js';
import { plural } from '../../common/plural.js';

const DAY = 86_400_000;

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
    private readonly risk: RiskService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  // ---------- overview (PRD §29) ----------

  async overview() {
    const active = await this.challenges.findBy({ status: In(['open', 'live', 'settling']) });
    // Credit stakes aren't money, so they stay out of the staked total.
    const ids = active.filter((c) => c.currency !== 'credits').map((c) => c.id);
    const staked = ids.length
      ? await this.participants.createQueryBuilder('p').select('COALESCE(SUM(p.stake), 0)', 'sum').where("p.challenge_id IN (:...ids) AND p.status = 'active'", { ids }).getRawOne<{ sum: string }>()
      : { sum: '0' };
    const pools = active.reduce((s, c) => s + c.sponsorPool, 0n);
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
      escrow: toUsd(BigInt(staked?.sum ?? '0') + pools),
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
    const [byUser, newUsers, byChallenge, paused] = await Promise.all([
      this.users.createQueryBuilder('u').select('u.status', 'status').addSelect('COUNT(*)::int', 'n').groupBy('u.status').getRawMany<{ status: string; n: number }>(),
      this.users.count({ where: { createdAt: MoreThan(week), status: Not('closed') } }),
      this.challenges.createQueryBuilder('c').select('c.status', 'status').addSelect('COUNT(*)::int', 'n').groupBy('c.status').getRawMany<{ status: string; n: number }>(),
      this.challenges.countBy({ moderationHold: Not(IsNull()), status: In(['pending_chain', 'open', 'live', 'settling']) }),
    ]);
    const u = (s: string) => byUser.find((r) => r.status === s)?.n ?? 0;
    const c = (s: string) => byChallenge.find((r) => r.status === s)?.n ?? 0;
    return {
      users: { total: u('active') + u('restricted') + u('suspended'), active: u('active'), restricted: u('restricted'), suspended: u('suspended'), newThisWeek: newUsers },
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

  // ---------- users ----------

  async listUsers(q?: string, status?: string) {
    const qb = this.users.createQueryBuilder('u').where("u.status != 'closed'");
    if (q) qb.andWhere(new Brackets((w) => w.where('u.handle ILIKE :q', { q: `%${q}%` }).orWhere('u.name ILIKE :q').orWhere('u.email ILIKE :q')));
    if (status) qb.andWhere('u.status = :status', { status });
    const users = await qb.orderBy('u.created_at', 'DESC').take(200).getMany();
    return Promise.all(users.map((u) => this.userRow(u)));
  }

  private async userRow(u: User) {
    const [trust, parts, conns, wallets] = await Promise.all([
      this.risk.trust(u.id),
      this.participants.findBy({ userId: u.id, status: Not('pending') }),
      this.connections.findBy({ userId: u.id }),
      this.wallets.findBy({ userId: u.id }),
    ]);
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
      challenges: parts.map((p) => ({ id: p.challenge!.slug, title: p.challenge!.title, status: p.status, stake: toUsd(p.stake), completed: p.verifiedCount, missed: p.missedCount })),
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

  async userIdForHandle(handle: string) {
    const u = await this.users.findOneBy({ handle: handle.toLowerCase() });
    if (!u) throw notFound('user');
    return u;
  }

  // ---------- risk ----------

  async riskFlags(status?: string) {
    const rows = await this.flags.find({ where: status ? { status: status as RiskFlag['status'] } : { status: In(['open', 'watching', 'restricted']) }, order: { score: 'DESC' }, take: 200 });
    const ids = [...new Set(rows.flatMap((r) => [r.userId, ...r.linkedUserIds]))];
    const users = ids.length ? await this.users.findBy({ id: In(ids) }) : [];
    const p = (id: string) => person(users.find((u) => u.id === id) ?? { name: 'Unknown', handle: '', hue: 0, avatarUrl: null });
    return rows.map((r) => ({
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
  }

  async setRisk(adminId: string, id: string, status: 'watching' | 'cleared', reason: string) {
    const f = await this.flags.findOneBy({ id });
    if (!f) throw notFound('risk case');
    await this.flags.update({ id }, { status, decidedById: adminId, decisionReason: reason });
    await this.audit.log(adminId, `Marked ${status}`, `Risk flag ${id}`, reason);
  }

  // ---------- challenges ----------

  async listChallenges(status?: string) {
    const where = status ? { status: status as Challenge['status'] } : {};
    const rows = await this.challenges.find({ where, order: { startsAt: 'DESC' }, take: 300 });
    const creators = rows.length ? await this.users.findBy({ id: In([...new Set(rows.map((c) => c.creatorId))]) }) : [];
    const orgs = rows.length ? await this.orgs.findBy({ id: In(rows.map((c) => c.orgId).filter((x): x is string => Boolean(x))) }) : [];
    return Promise.all(
      rows.map(async (c) => {
        // Credit challenges pay out in full at settlement, so what's held is every unsettled stake (people who
        // left stay in the pot as forfeits). On-chain stakes stay in the vault until each finisher claims.
        const credits = c.currency === 'credits';
        const staked = await this.participants
          .createQueryBuilder('p')
          .select('COALESCE(SUM(p.stake), 0)', 'sum')
          .where(`p.challenge_id = :id AND p.status IN ('active', 'completed', 'failed') AND ${credits ? 'p.settled = false' : 'p.claimed = false'}`, { id: c.id })
          .getRawOne<{ sum: string }>();
        const closed = c.status === 'ended' || c.status === 'cancelled';
        const v = await this.verifications.createQueryBuilder('v').select('v.state', 'state').addSelect('COUNT(*)::int', 'n').where('v.challenge_id = :id', { id: c.id }).groupBy('v.state').getRawMany<{ state: string; n: number }>();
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
          disputes: await this.disputes.countBy({ challengeId: c.id }),
          flagged: c.moderationHold ?? undefined,
          providers: c.providers.map((p) => PROVIDER_LABELS[p]),
          address: c.vaultPda ? `${c.vaultPda.slice(0, 4)}…${c.vaultPda.slice(-4)}` : '—',
          vault: c.vaultPda,
        };
      }),
    );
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
   * Where the platform's money goes. The program pays joining fees and the platform share of
   * forfeits straight to the treasury wallet when a challenge settles; nobody here can move it.
   */
  async treasury() {
    const wallet = this.chain.treasuryAddress;
    const [config, usdc, native] = await Promise.all([
      this.chain.fetchConfig().catch(() => null),
      wallet ? this.chain.usdcBalance(wallet).catch(() => null) : Promise.resolve(null),
      wallet ? this.chain.nativeBalance(wallet).catch(() => null) : Promise.resolve(null),
    ]);
    const settled = await this.challenges.find({ where: { status: 'ended', platformRevenue: Not(IsNull()) }, order: { settledAt: 'DESC' } });
    const join = (c: Challenge) => c.platformJoinFees ?? 0n;
    const total = (c: Challenge) => c.platformRevenue ?? 0n;
    const sum = (list: Challenge[], f: (c: Challenge) => bigint) => list.reduce((s, c) => s + f(c), 0n);
    const last30 = settled.filter((c) => c.settledAt && c.settledAt.getTime() > Date.now() - 30 * DAY);

    // Joining fees already paid into running challenges: they reach the treasury at settlement,
    // or go back to people if a challenge is cancelled.
    const held = await this.participants
      .createQueryBuilder('p')
      .innerJoin('p.challenge', 'c')
      .select('COALESCE(SUM(p.join_fee), 0)', 'sum')
      .where('c.on_chain = true AND c.status IN (:...open)', { open: ['open', 'live', 'settling'] })
      .andWhere('p.status = :active', { active: 'active' })
      .getRawOne<{ sum: string }>();

    const months = Array.from({ length: 12 }, (_, i) => {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() - (11 - i));
      return { key: d.toISOString().slice(0, 7), label: d.toLocaleString('en', { month: 'short', year: 'numeric', timeZone: 'UTC' }) };
    });
    const monthly = months.map((m) => {
      const inMonth = settled.filter((c) => c.settledAt?.toISOString().slice(0, 7) === m.key);
      return { month: m.label, joinFees: toUsd(sum(inMonth, join)), forfeitShare: toUsd(sum(inMonth, total) - sum(inMonth, join)) };
    });

    const explorer = (a: string) => this.chain.explorerAddress(a);
    const fees = await this.settings.fees();
    const liquidity = await this.liquidity(explorer);
    return {
      liquidity,
      cluster: this.chain.network,
      chain: this.chain.kind,
      // `native` is the chain's own coin (XLM on Stellar, SOL on Solana); `coin` says which.
      wallet: wallet ? { address: wallet, explorer: explorer(wallet), usdc: usdc === null ? null : toUsd(usdc), native, coin: this.chain.kind === 'stellar' ? 'XLM' : 'SOL' } : null,
      // The program only pays the treasury it has on record; the API's setting must match it.
      program: config
        ? {
            treasury: config.treasury,
            matches: wallet ? config.treasury === wallet : false,
            admin: config.admin,
            joinPercent: config.joinFeeBps / 100,
            platformSharePercent: config.feeBps / 100,
            paused: config.paused,
          }
        : null,
      fees: { joinPercent: fees.joinBps / 100, platformSharePercent: fees.forfeitBps / 100 },
      totals: {
        allTime: toUsd(sum(settled, total)),
        last30: toUsd(sum(last30, total)),
        joinFees: toUsd(sum(settled, join)),
        forfeitShare: toUsd(sum(settled, total) - sum(settled, join)),
        heldInEscrow: toUsd(BigInt(held?.sum ?? '0')),
        challenges: settled.length,
      },
      monthly,
      recent: settled.slice(0, 50).map((c) => ({
        id: c.slug,
        title: c.title,
        settledAt: c.settledAt?.toISOString() ?? null,
        total: toUsd(total(c)),
        joinFees: toUsd(join(c)),
        forfeitShare: toUsd(total(c) - join(c)),
        finishers: c.finisherCount ?? 0,
      })),
    };
  }

  /**
   * What the platform's own hot wallet holds against what it owes. Organization sponsor fees wait
   * there until each challenge ends (then go to the treasury, or back if it's cancelled), so its USDC
   * must cover them. Also flags card payments that need a manual check.
   */
  private async liquidity(explorer: (a: string) => string) {
    const platform = this.chain.platformAddress;
    const [usdc, sol, held, purchases] = await Promise.all([
      platform ? this.chain.usdcBalance(platform).catch(() => null) : Promise.resolve(null),
      platform ? this.chain.nativeBalance(platform).catch(() => null) : Promise.resolve(null),
      this.sponsorRows.createQueryBuilder('s').select('COALESCE(SUM(s.fee), 0)', 'sum').addSelect('COUNT(*)', 'n').where("s.fee_status = 'held'").getRawOne<{ sum: string; n: string }>(),
      this.purchaseRows.createQueryBuilder('p').select('p.status', 'status').addSelect('COUNT(*)', 'n').where("p.status IN ('pending', 'mismatch')").groupBy('p.status').getRawMany<{ status: string; n: string }>(),
    ]);
    const owed = BigInt(held?.sum ?? '0');
    return {
      // `sol` is the chain's native coin: SOL on Solana, XLM on Stellar (`native` says which).
      platformWallet: platform ? { address: platform, explorer: explorer(platform), usdc: usdc === null ? null : toUsd(usdc), sol, native: this.chain.kind === 'stellar' ? 'XLM' : 'SOL' } : null,
      sponsorFeesHeld: { amount: toUsd(owed), count: Number(held?.n ?? 0) },
      /** null when the balance couldn't be read. */
      covered: usdc === null ? null : usdc >= owed,
      purchasesPending: Number(purchases.find((r) => r.status === 'pending')?.n ?? 0),
      purchasesNeedingCheck: Number(purchases.find((r) => r.status === 'mismatch')?.n ?? 0),
    };
  }

  /**
   * Every way Stake-Sync earns, by stream. Real money (USDC): joining fees and the platform share of
   * forfeits (paid by the escrow program at settlement), and organization sponsor fees. Credits: the
   * joining fees and forfeits credit challenges keep. Card sales: what Paystack collected for credits,
   * in its own currency. Currencies are never added together.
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

    const [onChain, sponsorFees, creditChallenges, cards, heldInEscrow, sponsorHeld, paidWithdrawals] = await Promise.all([
      this.challenges.find({ where: { status: 'ended', platformRevenue: Not(IsNull()) }, order: { settledAt: 'DESC' } }),
      this.sponsorRows.find({ where: { feeStatus: 'paid' }, order: { updatedAt: 'DESC' } }),
      this.creditRows
        .createQueryBuilder('e')
        .innerJoin(Challenge, 'c', 'c.id = e.challenge_id')
        .select('c.id', 'id')
        .addSelect('c.slug', 'slug')
        .addSelect('c.title', 'title')
        .addSelect('c.settled_at', 'settledAt')
        .addSelect(`COALESCE(-SUM(e.amount) FILTER (WHERE e.kind = 'join_fee'), 0)`, 'joinFees')
        .addSelect(`COALESCE(-SUM(e.amount) FILTER (WHERE e.kind = 'sponsor_fee'), 0)`, 'sponsorFees')
        .addSelect(`COALESCE(-SUM(e.amount) FILTER (WHERE e.kind = 'freeze_fee'), 0)`, 'freezeFees')
        .addSelect(`(SELECT COALESCE(SUM(LEAST(p.leave_fee, p.stake)), 0) FROM participants p WHERE p.challenge_id = c.id AND p.left_at IS NOT NULL)`, 'leaveFees')
        .addSelect(`BOOL_OR(c.participant_limit = 2 AND c.privacy = 'private')`, 'duel')
        .addSelect('COALESCE(-SUM(e.amount), 0)', 'net')
        .where("c.status = 'ended' AND c.currency = 'credits'")
        .groupBy('c.id')
        .getRawMany<{ id: string; slug: string; title: string; settledAt: Date | null; joinFees: string; sponsorFees: string; freezeFees: string; leaveFees: string; duel: boolean | null; net: string }>(),
      this.purchaseRows.find({ where: { status: 'paid' }, order: { settledAt: 'DESC' } }),
      this.participants
        .createQueryBuilder('p')
        .innerJoin('p.challenge', 'c')
        .select('COALESCE(SUM(p.join_fee), 0)', 'sum')
        .where('c.on_chain = true AND c.status IN (:...open)', { open: ['open', 'live', 'settling'] })
        .andWhere("p.status = 'active'")
        .getRawOne<{ sum: string }>(),
      this.sponsorRows.createQueryBuilder('s').select('COALESCE(SUM(s.fee), 0)', 'sum').where("s.fee_status = 'held'").getRawOne<{ sum: string }>(),
      // Only paid withdrawals earn their fee: a rejected, cancelled or reversed one returns it.
      this.withdrawalRows.find({ where: { status: 'paid' }, order: { paidAt: 'DESC' } }).then((rows) => rows.filter((w) => w.fee > 0n)),
    ]);

    type Item = { at: Date | null; join: bigint; kept: bigint; duel: bigint; sponsor: bigint; leave: bigint; freeze: bigint };
    const usdcChallenges: Item[] = onChain.map((c) => ({ at: c.settledAt, join: c.platformJoinFees ?? 0n, kept: (c.platformRevenue ?? 0n) - (c.platformJoinFees ?? 0n), duel: 0n, sponsor: 0n, leave: 0n, freeze: 0n }));
    // A credit challenge's net is everything members and sponsors paid in and didn't get back. Split it
    // into joining fees, organization sponsor fees, and the rest: the 20% winner fee on a 1-on-1, or
    // the platform's share of forfeits on a group challenge.
    const credit: Item[] = creditChallenges.map((r) => {
      const net = BigInt(r.net);
      const join = BigInt(r.joinFees);
      const sponsor = BigInt(r.sponsorFees);
      const freeze = BigInt(r.freezeFees);
      const leave = BigInt(r.leaveFees);
      const rest = net - join - sponsor - freeze - leave > 0n ? net - join - sponsor - freeze - leave : 0n;
      return { at: r.settledAt ? new Date(r.settledAt) : null, join, sponsor, leave, freeze, kept: r.duel ? 0n : rest, duel: r.duel ? rest : 0n };
    });
    const sum = <T>(list: T[], f: (x: T) => bigint, recent = false, at: (x: T) => Date | null = () => null) =>
      list.filter((x) => !recent || (at(x)?.getTime() ?? 0) > since30).reduce((s, x) => s + f(x), 0n);
    const itemAt = (x: Item) => x.at;
    const feeAt = (s: SponsorContribution) => s.updatedAt;
    const cardAt = (p: Purchase) => p.settledAt;
    const paidAt = (w: Withdrawal) => w.paidAt;
    const major = (minor: bigint) => Number(minor) / 100;

    const currencies = [...new Set(cards.map((p) => p.currency))];
    const stream = (key: string, label: string, unit: string, note: string, all: bigint, last30: bigint, money: (n: bigint) => number = toUsd) => ({
      key,
      label,
      unit,
      note,
      allTime: money(all),
      last30: money(last30),
    });
    const streams = [
      stream('usdc_join', 'Joining fees', 'USDC', 'Fee on top of every stake, paid to the treasury when the challenge settles.', sum(usdcChallenges, (x) => x.join), sum(usdcChallenges, (x) => x.join, true, itemAt)),
      stream('usdc_forfeit', 'Share of forfeits', 'USDC', 'The platform share of stakes and penalties lost by people who missed, plus forfeits nobody won.', sum(usdcChallenges, (x) => x.kept), sum(usdcChallenges, (x) => x.kept, true, itemAt)),
      stream('usdc_sponsor', 'Sponsor fees', 'USDC', 'Fee organizations pay on top of a sponsorship, released once the challenge ends.', sum(sponsorFees, (s) => s.fee), sum(sponsorFees, (s) => s.fee, true, feeAt)),
      stream('credit_join', 'Joining fees', 'credits', 'The 2% fee on top of every credit stake, kept when the challenge settles.', sum(credit, (x) => x.join), sum(credit, (x) => x.join, true, itemAt)),
      stream('credit_forfeit', 'Share of forfeits', 'credits', 'The platform share of credit stakes lost by people who missed, plus forfeits nobody won.', sum(credit, (x) => x.kept), sum(credit, (x) => x.kept, true, itemAt)),
      stream('credit_duel', '1-on-1 winner fee', 'credits', 'The 20% kept from what a 1-on-1 winner takes from the other person (not from their own stake).', sum(credit, (x) => x.duel), sum(credit, (x) => x.duel, true, itemAt)),
      stream('credit_sponsor', 'Sponsor fees', 'credits', 'The fee organizations pay on top of a credit sponsor pool.', sum(credit, (x) => x.sponsor), sum(credit, (x) => x.sponsor, true, itemAt)),
      stream('credit_leave', 'Early-leave fees', 'credits', 'The share of a leaver’s stake kept before forfeits are split, when they leave a group challenge after it started.', sum(credit, (x) => x.leave), sum(credit, (x) => x.leave, true, itemAt)),
      stream('credit_freeze', 'Freeze fees', 'credits', 'The fee charged when a member uses their freeze.', sum(credit, (x) => x.freeze), sum(credit, (x) => x.freeze, true, itemAt)),
      stream('withdrawal_fee', 'Withdrawal fees', 'credits', 'The fee kept from each paid withdrawal (1.5%, at least 0.50 credits by default).', sum(paidWithdrawals, (w) => w.fee), sum(paidWithdrawals, (w) => w.fee, true, paidAt)),
      ...currencies.map((cur) => {
        const mine = cards.filter((p) => p.currency === cur);
        return {
          ...stream(`card_${cur.toLowerCase()}`, 'Credit sales (card, transfer, USSD)', cur, `Collected by Paystack for ${mine.length} purchase${mine.length === 1 ? '' : 's'}. Paystack holds the money until it settles to the company bank account.`, sum(mine, (p) => p.paidMinor ?? 0n), sum(mine, (p) => p.paidMinor ?? 0n, true, cardAt), major),
          count: mine.length,
        };
      }),
    ];

    const monthly = months.map((m) => {
      const inM = <T>(list: T[], at: (x: T) => Date | null) => list.filter((x) => monthOf(at(x)) === m.key);
      const u = inM(usdcChallenges, itemAt);
      const cr = inM(credit, itemAt);
      return {
        month: m.label,
        usdcJoin: toUsd(sum(u, (x) => x.join)),
        usdcForfeit: toUsd(sum(u, (x) => x.kept)),
        usdcSponsor: toUsd(sum(inM(sponsorFees, feeAt), (s) => s.fee)),
        creditJoin: toUsd(sum(cr, (x) => x.join)),
        creditForfeit: toUsd(sum(cr, (x) => x.kept)),
        creditDuel: toUsd(sum(cr, (x) => x.duel)),
        creditSponsor: toUsd(sum(cr, (x) => x.sponsor)),
        withdrawalFee: toUsd(sum(inM(paidWithdrawals, paidAt), (w) => w.fee)),
        creditLeave: toUsd(sum(cr, (x) => x.leave)),
        creditFreeze: toUsd(sum(cr, (x) => x.freeze)),
        card: Object.fromEntries(currencies.map((cur) => [cur, major(sum(inM(cards, cardAt).filter((p) => p.currency === cur), (p) => p.paidMinor ?? 0n))])),
      };
    });

    const recent = [
      ...onChain.map((c) => ({ at: c.settledAt?.toISOString() ?? null, kind: 'Challenge settled', title: c.title, href: `/challenges?c=${c.slug}`, amount: toUsd(c.platformRevenue ?? 0n), unit: 'USDC' })),
      ...creditChallenges.map((r) => ({ at: r.settledAt ? new Date(r.settledAt).toISOString() : null, kind: 'Credit challenge settled', title: r.title, href: `/challenges?c=${r.slug}`, amount: toUsd(BigInt(r.net) > 0n ? BigInt(r.net) : 0n), unit: 'credits' })),
      ...sponsorFees.map((s) => ({ at: s.updatedAt.toISOString(), kind: 'Sponsor fee released', title: 'Organization sponsorship', href: null, amount: toUsd(s.fee), unit: 'USDC' })),
      ...paidWithdrawals.map((w) => ({ at: w.paidAt?.toISOString() ?? null, kind: 'Withdrawal fee', title: `${w.currency} withdrawal`, href: null, amount: toUsd(w.fee), unit: 'credits' })),
      ...cards.map((p) => ({ at: p.settledAt?.toISOString() ?? p.createdAt.toISOString(), kind: 'Credit purchase', title: plural(toUsd(p.credits), 'credit'), href: null, amount: major(p.paidMinor ?? 0n), unit: p.currency })),
    ]
      .filter((r) => r.amount > 0)
      .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
      .slice(0, 60);

    const total = (unit: string, key: 'allTime' | 'last30') => streams.filter((x) => x.unit === unit).reduce((n, x) => n + x[key], 0);
    return {
      totals: [
        { unit: 'USDC', allTime: total('USDC', 'allTime'), last30: total('USDC', 'last30') },
        ...currencies.map((cur) => ({ unit: cur, allTime: total(cur, 'allTime'), last30: total(cur, 'last30') })),
        { unit: 'credits', allTime: total('credits', 'allTime'), last30: total('credits', 'last30') },
      ],
      streams,
      monthly,
      currencies,
      /** Earned but not yet paid out to the treasury. */
      pending: { joinFeesInEscrow: toUsd(BigInt(heldInEscrow?.sum ?? '0')), sponsorFeesHeld: toUsd(BigInt(sponsorHeld?.sum ?? '0')) },
      recent,
    };
  }

  /**
   * Credit challenges and where each one is in settlement: running, in its dispute window, waiting
   * on something (and what), ready, or settled in the last 14 days. Settlement itself runs every
   * minute (LifecycleService); this only reports. Amounts are credits (1 credit = $1).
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

  async auditLog(q?: string, before?: string) {
    const qb = this.auditRows.createQueryBuilder('a').orderBy('a.created_at', 'DESC').take(200);
    if (q) qb.where(new Brackets((w) => w.where('a.action ILIKE :q', { q: `%${q}%` }).orWhere('a.target ILIKE :q').orWhere('a.actor_name ILIKE :q').orWhere('a.reason ILIKE :q')));
    if (before) qb.andWhere('a.created_at < :before', { before: new Date(before) });
    const rows = await qb.getMany();
    return rows.map((a) => ({ id: a.id, at: a.createdAt.toISOString(), actor: a.actorName, action: a.action, target: a.target, reason: a.reason }));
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
