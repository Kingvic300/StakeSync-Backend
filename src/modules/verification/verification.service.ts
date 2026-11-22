import { fetchPost } from './clients/posts.js';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Like, Not, Repository } from 'typeorm';
import { Events, type AccountRefreshedEvent, type ChallengeEvent, type LinkedEvent, type PeriodDecidedEvent, type WalletLinkedEvent } from '../../common/events.js';
import { ProviderAuthError, ProviderUnavailable } from '../../common/http.js';
import { inBatches } from '../../common/batch.js';
import { isAccountProvider, PROVIDER_LABELS } from '../../common/providers.js';
import { CryptoService } from '../../core/crypto.service.js';
import { OAuthService } from '../auth/oauth.service.js';
import { Challenge, Participant, type ProviderKey } from '../challenges/entities/challenge.entities.js';
import { currentPeriod, endedPeriods, periodEnd, periodStart, settleAfter } from '../challenges/schedule.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { RiskService } from '../risk/risk.service.js';
import { ConnectedAccount, User, Wallet } from '../users/entities/user.entities.js';
import { ProofsService } from './proofs.service.js';
import type { AdapterContext, DayResult, VerificationAdapter } from './adapters/adapter.js';
import { SteamAdapter, TodoistAdapter, TwitchAdapter, YoutubeAdapter } from './adapters/apps.adapters.js';
import { ChesscomAdapter, LichessAdapter } from './adapters/chess.adapter.js';
import { CodeforcesAdapter } from './adapters/codeforces.adapter.js';
import { DuolingoAdapter } from './adapters/duolingo.adapter.js';
import { GithubAdapter } from './adapters/github.adapter.js';
import { LeetcodeAdapter } from './adapters/leetcode.adapter.js';
import { CameraAdapter, CheckinAdapter, FriendsAdapter, HealthAdapter, PhotoAdapter, PostAdapter, ReadingAdapter } from './adapters/proof.adapters.js';
import { SolanaAdapter } from './adapters/solana.adapter.js';
import { WakatimeAdapter } from './adapters/wakatime.adapter.js';
import { ProofSubmission, Verification, type ProofState } from './entities/verification.entities.js';
import { ProviderHealthService } from './provider-health.service.js';
import { AppError, errMsg } from '../../common/errors.js';
import { isDuel } from '../../common/settlement-math.js';

const MIN = 60_000;
/** Start of the detail on a day failed only because the connection stopped working (see checkDay). Straight apostrophe: older rows use it. */
const NO_CONNECTION = "We couldn't check this day because your";
const BACKOFF = [10, 30, 60, 120, 240, 480].map((m) => m * MIN);
const MAX_JOBS_PER_TICK = 300;
/** How often live progress is re-read for count challenges. LeetCode is unofficial and rate-sensitive, so hourly. */
/** Provider pings go out this many at a time, with a pause between batches. */
const PING_BATCH = 5;
const PING_PAUSE_MS = 2000;

const PROGRESS_EVERY: Partial<Record<ProviderKey, number>> = { leetcode: 60 * MIN };

type Combined = { kind: 'result'; result: DayResult } | { kind: 'unavailable'; auth: boolean; reason: string };

/**
 * The verification engine (PRD §9, §10, §32). Checks each ended period for each participant through
 * the challenge's adapters. Provider failures are retried with backoff and, if they last, the period
 * is excused: a technical failure never becomes a user failure.
 */
/**
 * Whether a video or post is still up: YouTube's and the platforms' embed lookups answer 404 (or
 * 401/403 for private) once it's gone. Null when the site can't be reached right now.
 */
async function stillPublic(provider: string, url: string): Promise<boolean | null> {
  const lookup =
    provider === 'youtube'
      ? `https://www.youtube.com/oembed?${new URLSearchParams({ url, format: 'json' })}`
      : null;
  try {
    if (lookup) {
      const res = await fetch(lookup, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return true;
      return [401, 403, 404, 410].includes(res.status) ? false : null;
    }
    await fetchPost(url);
    return true;
  } catch (e) {
    // fetchPost says "not public" for posts that are gone; anything else is the site being down.
    return e instanceof AppError && e.code === 'post_not_found' ? false : null;
  }
}

@Injectable()
export class VerificationService {
  private readonly log = new Logger('Verification');
  private readonly adapters: Map<ProviderKey, VerificationAdapter>;
  private readonly graceMs: number;
  private running = false;

  constructor(
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Verification) private readonly verifications: Repository<Verification>,
    @InjectRepository(ProofSubmission) private readonly proofs: Repository<ProofSubmission>,
    private readonly proofService: ProofsService,
    @InjectRepository(ConnectedAccount) private readonly connections: Repository<ConnectedAccount>,
    @InjectRepository(Wallet) private readonly wallets: Repository<Wallet>,
    private readonly health: ProviderHealthService,
    private readonly crypto: CryptoService,
    private readonly oauth: OAuthService,
    private readonly risk: RiskService,
    private readonly notifications: NotificationsService,
    private readonly events: EventEmitter2,
    config: ConfigService,
    github: GithubAdapter,
    solana: SolanaAdapter,
    leetcode: LeetcodeAdapter,
    codeforces: CodeforcesAdapter,
    wakatime: WakatimeAdapter,
    duolingo: DuolingoAdapter,
    chesscom: ChesscomAdapter,
    lichess: LichessAdapter,
    camera: CameraAdapter,
    healthAdapter: HealthAdapter,
    photo: PhotoAdapter,
    post: PostAdapter,
    friends: FriendsAdapter,
    checkin: CheckinAdapter,
    youtube: YoutubeAdapter,
    twitch: TwitchAdapter,
    steam: SteamAdapter,
    todoist: TodoistAdapter,
    reading: ReadingAdapter,
  ) {
    this.adapters = new Map<ProviderKey, VerificationAdapter>(
      [github, solana, leetcode, codeforces, wakatime, duolingo, chesscom, lichess, camera, healthAdapter, photo, post, friends, checkin, youtube, twitch, steam, todoist, reading].map((a) => [a.key, a]),
    );
    this.graceMs = (config.get<number>('verification.unavailableGraceHours') ?? 24) * 3600_000;
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.proofService.approveOverdue();
      await this.proofService.purgeOldVideos();
      await this.runDays();
      await this.runCounts();
      await this.recheckRemoved();
    } catch (e) {
      this.log.error('Verification tick failed', e instanceof Error ? e.stack : e);
    } finally {
      this.running = false;
    }
  }

  // ---------- fair play: proof taken down after it counted ----------

  /**
   * Before a fair-play challenge pays out, every video and post that counted is looked up again.
   * One that was deleted or made private since doesn't count: the day becomes a miss (which the
   * person can dispute). Each one is checked once; an unreachable site is tried again later.
   */
  private async recheckRemoved() {
    const settling = (await this.challenges.findBy({ status: 'settling' })).filter((c) => c.verificationConfig.strict && c.providers.some((p) => p === 'youtube' || p === 'post'));
    if (!settling.length) return;
    const rows = await this.verifications.find({
      where: { challengeId: In(settling.map((c) => c.id)), state: 'verified', provider: In(['youtube', 'post']) },
      take: 200,
    });
    for (const row of rows.filter((r) => !r.evidence?.rechecked)) {
      const links = row.provider === 'youtube'
        ? ((row.evidence.videos as { id: string }[] | undefined) ?? []).map((v) => `https://www.youtube.com/watch?v=${v.id}`)
        : ((row.evidence.posts as { url?: string }[] | undefined) ?? []).map((p) => p.url).filter((u): u is string => Boolean(u));
      let gone: boolean | null = false;
      for (const url of links) {
        const up = await stillPublic(row.provider, url);
        if (up === null) gone = null;
        else if (!up) {
          gone = true;
          break;
        }
      }
      if (gone === null) continue; // couldn't tell; next tick
      if (!gone) {
        await this.save(row, { evidence: { ...row.evidence, rechecked: true } });
        continue;
      }
      const c = settling.find((x) => x.id === row.challengeId)!;
      const p = await this.participants.findOneBy({ id: row.participantId });
      if (!p) continue;
      const what = row.provider === 'youtube' ? 'video' : 'post';
      await this.decide(c, p, row, 'failed', `The ${what} that counted for this day was deleted or made private before the challenge paid out. Dispute it if that’s wrong.`, { ...row.evidence, rechecked: true, removed: true });
    }
  }

  // ---------- day-by-day challenges ----------

  private async runDays() {
    const now = new Date();
    const list = (await this.challenges.findBy({ status: In(['live', 'settling']), mode: 'days' })).filter((c) => endedPeriods(c, now) > 0);
    if (!list.length) return;
    const ids = list.map((c) => c.id);
    // Two queries for every live challenge, not two per challenge. Results load without their
    // evidence (often large); the full rows are fetched only for the days that need a check.
    const [allPs, allRows] = await Promise.all([
      this.participants.findBy({ challengeId: In(ids), status: 'active' }),
      this.verifications.find({ where: { challengeId: In(ids) }, select: { id: true, challengeId: true, participantId: true, period: true, state: true, nextAttemptAt: true } }),
    ]);
    const jobs: { c: Challenge; p: Participant; period: number; row?: Verification }[] = [];
    for (const c of list) {
      const ended = endedPeriods(c, now);
      const ps = allPs.filter((p) => p.challengeId === c.id);
      if (!ps.length) continue;
      const byKey = new Map(allRows.filter((r) => r.challengeId === c.id).map((r) => [`${r.participantId}:${r.period}`, r]));
      const upgradeUntil = settleAfter(c).getTime() - 2 * 3600_000;
      for (const p of ps) {
        for (let period = 0; period < ended; period++) {
          if (p.freezeFrom !== null && period >= p.freezeFrom && period < p.freezeFrom + c.freezePeriods) continue;
          const row = byKey.get(`${p.id}:${period}`);
          if (row && ['verified', 'failed', 'disputed'].includes(row.state)) continue;
          // Excused days keep being retried for a while: if the data shows up, they become verified.
          if (row?.state === 'excused' && now.getTime() > upgradeUntil) continue;
          if (row?.nextAttemptAt && row.nextAttemptAt > now) continue;
          jobs.push({ c, p, period, row });
          if (jobs.length >= MAX_JOBS_PER_TICK) break;
        }
      }
    }
    // The days being checked need their full rows (evidence, attempts): one query for all of them.
    const fullIds = jobs.map((j) => j.row?.id).filter((x): x is string => Boolean(x));
    const full = new Map(fullIds.length ? (await this.verifications.findBy({ id: In(fullIds) })).map((r) => [r.id, r]) : []);
    for (const j of jobs) if (j.row) j.row = full.get(j.row.id) ?? j.row;
    for (let i = 0; i < jobs.length; i += 5) {
      await Promise.all(jobs.slice(i, i + 5).map((j) => this.checkDay(j.c, j.p, j.period, j.row).catch((e) => this.log.error(`check ${j.p.id}/${j.period}`, e instanceof Error ? e.stack : e))));
    }
  }

  async checkDay(c: Challenge, p: Participant, period: number, existing?: Verification) {
    const from = periodStart(c, period);
    const to = periodEnd(c, period);
    const row =
      existing ??
      (await this.verifications.findOneBy({ participantId: p.id, period })) ??
      this.verifications.create({ participantId: p.id, challengeId: c.id, userId: p.userId, period, provider: c.providers[0], state: 'pending', attempts: 0 });
    const combined = await this.runAdapters(c, p, from, to, period);
    const now = new Date();
    row.attempts = (row.attempts ?? 0) + 1;

    if (combined.kind === 'unavailable') {
      if (row.state === 'excused') return this.save(row, { nextAttemptAt: new Date(now.getTime() + BACKOFF[Math.min(row.attempts, BACKOFF.length - 1)]) });
      const first = row.firstUnavailableAt ?? now;
      if (now.getTime() - first.getTime() >= this.graceMs) {
        // A revoked connection is the person's to fix, so it can be disputed; an outage is excused.
        if (combined.auth) return this.decide(c, p, row, 'failed', `${NO_CONNECTION} ${PROVIDER_LABELS[row.provider]} connection stopped working. Reconnect it and we’ll check again, or dispute it if you did the work.`, {});
        return this.decide(c, p, row, 'excused', `${PROVIDER_LABELS[row.provider]} couldn't be reached`, { reason: combined.reason });
      }
      return this.save(row, {
        state: 'unavailable',
        firstUnavailableAt: first,
        detail: combined.auth ? `Reconnect ${PROVIDER_LABELS[row.provider]} so we can check this day` : `Waiting for ${PROVIDER_LABELS[row.provider]}; we'll keep trying`,
        nextAttemptAt: new Date(now.getTime() + BACKOFF[Math.min(row.attempts - 1, BACKOFF.length - 1)]),
      });
    }

    const r = combined.result;
    if (row.state === 'excused') {
      // Only an upgrade is possible from here.
      if (r.outcome === 'verified') return this.verifiedOrReview(c, p, row, r);
      return this.save(row, { nextAttemptAt: new Date(now.getTime() + BACKOFF[Math.min(row.attempts, BACKOFF.length - 1)]) });
    }
    if (r.outcome === 'waiting') return this.save(row, { state: 'pending', detail: r.detail, nextAttemptAt: new Date(now.getTime() + 15 * MIN) });
    if (r.outcome === 'verified') return this.verifiedOrReview(c, p, row, r);

    // A miss during a provider incident is protected (PRD §3, §32).
    for (const prov of c.providers) {
      if (await this.health.overlapsOutage(prov, from, to)) {
        return this.decide(c, p, row, 'excused', `${PROVIDER_LABELS[prov]} had problems that day, so it can't count against you`, r.evidence ?? {});
      }
    }
    return this.decide(c, p, row, 'failed', r.detail, r.evidence ?? {}, r);
  }

  /** Runs every provider for the window. With two providers, a day needs both. */
  private async runAdapters(c: Challenge, p: Participant, from: Date, to: Date, period: number | null): Promise<Combined> {
    const results: DayResult[] = [];
    for (const key of c.providers) {
      const adapter = this.adapters.get(key)!;
      const started = Date.now();
      try {
        const ctx = await this.context(c, p, key, from, to, period);
        const r = await adapter.day(ctx);
        this.health.record(key, true, Date.now() - started);
        results.push(r);
      } catch (e) {
        if (e instanceof ProviderAuthError) {
          await this.connections.update({ userId: p.userId, provider: key as ConnectedAccount['provider'] }, { status: 'needs_reconnect' });
          await this.notifications.notify(p.userId, {
            kind: 'problem',
            title: `Reconnect ${PROVIDER_LABELS[key]}`,
            body: `We can't check your progress until you reconnect ${PROVIDER_LABELS[key]}. Nothing counts against you while we wait.`,
            href: '/profile',
            dedupeKey: `reconnect:${p.userId}:${key}:${new Date().toISOString().slice(0, 10)}`,
            email: true,
          });
          return { kind: 'unavailable', auth: true, reason: 'credentials rejected' };
        }
        if (e instanceof ProviderUnavailable || e instanceof MissingConnection) {
          if (e instanceof ProviderUnavailable) this.health.record(key, false, Date.now() - started);
          return { kind: 'unavailable', auth: e instanceof MissingConnection, reason: e.message };
        }
        // Unknown errors are ours, not the person's: treat as unavailable and log.
        this.log.error(`${key} adapter error`, e instanceof Error ? e.stack : e);
        this.health.record(key, false, Date.now() - started);
        return { kind: 'unavailable', auth: false, reason: 'internal error' };
      }
    }
    if (results.some((r) => r.outcome === 'waiting')) return { kind: 'result', result: { outcome: 'waiting', detail: results.find((r) => r.outcome === 'waiting')!.detail } };
    const failed = results.find((r) => r.outcome === 'failed');
    if (failed) return { kind: 'result', result: { ...failed, evidence: Object.assign({}, ...results.map((r) => r.evidence ?? {})) } };
    return {
      kind: 'result',
      result: {
        outcome: 'verified',
        detail: results.map((r) => r.detail).join(' · '),
        evidence: Object.assign({}, ...results.map((r) => r.evidence ?? {})),
        fingerprints: results.flatMap((r) => r.fingerprints ?? []),
        review: results.find((r) => r.review)?.review,
        units: results[0]?.units,
        baselinePatch: Object.assign({}, ...results.map((r) => r.baselinePatch ?? {})),
      },
    };
  }

  private async context(c: Challenge, p: Participant, key: ProviderKey, from: Date, to: Date, period: number | null): Promise<AdapterContext> {
    const ctx: AdapterContext = { challenge: c, participant: p, from, to, proofs: [], now: new Date() };
    if (isAccountProvider(key)) {
      const conn = await this.connections.findOneBy({ userId: p.userId, provider: key as ConnectedAccount['provider'] });
      if (!conn) throw new MissingConnection(key);
      ctx.account = conn.username;
      ctx.externalId = conn.externalId;
      // Refreshes expiring GitHub and WakaTime tokens; a refused refresh throws ProviderAuthError (reconnect).
      ctx.token = (await this.oauth.tokenFor(conn)) ?? undefined;
      if (key === 'github' && !ctx.token) throw new MissingConnection(key);
    }
    if (key === 'solana') {
      const w = await this.wallets.findOne({ where: { userId: p.userId, kind: 'external', verifiedAt: Not(IsNull()) }, order: { primary: 'DESC' } });
      if (!w) throw new MissingConnection(key);
      ctx.wallet = w.address;
    }
    if (['photo', 'camera', 'health', 'post', 'friends', 'checkin'].includes(key)) {
      const kind = (key === 'friends' ? 'claim' : key) as ProofSubmission['kind'];
      ctx.proofs = await this.proofs.findBy({ participantId: p.id, kind, ...(period !== null ? { period } : {}) });
    }
    return ctx;
  }

  /**
   * Hourly: logs LeetCode days still pending after the six-hour lag window, so a stuck one shows up
   * in the logs instead of silently waiting. Changes nothing.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async watchStuckLeetcode() {
    const cutoff = new Date(Date.now() - 6 * 3600_000);
    const stuck = await this.verifications.createQueryBuilder('v').where("v.provider = 'leetcode' AND v.state = 'pending' AND v.updated_at < :cutoff", { cutoff }).getCount();
    if (stuck) this.log.warn(`${stuck} LeetCode day(s) have been pending for over six hours; check LeetCode's total and the submission list`);
  }

  // ---------- auto-tick: a day counts the moment the work shows up ----------

  /**
   * Any single-provider day verifies as soon as the provider shows the work, instead of waiting for
   * the day to end. Only a verified result is recorded here; anything else waits for the day's end.
   * Batched and staggered like every provider ping.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async autoTick() {
    const now = new Date();
    // Single-provider day challenges: a verified result counts now. Two-provider days still wait for both.
    const list = (await this.challenges.findBy({ status: 'live', mode: 'days' })).filter((c) => c.providers.length === 1);
    for (const c of list) {
      const period = currentPeriod(c, now);
      if (period === null) continue;
      const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
      const rows = await this.verifications.findBy({ challengeId: c.id, period });
      const byPerson = new Map(rows.map((r) => [r.participantId, r]));
      const todo = ps.filter((p) => {
        const row = byPerson.get(p.id);
        if (row && !['pending', 'unavailable'].includes(row.state)) return false;
        return !(p.freezeFrom !== null && period >= p.freezeFrom && period < p.freezeFrom + c.freezePeriods);
      });
      await inBatches(todo, PING_BATCH, PING_PAUSE_MS, (p) =>
        this.tickOne(c, p, period, byPerson.get(p.id)).catch((e) => this.log.error(`auto-tick ${p.id}/${period}`, e instanceof Error ? e.stack : e)),
      );
    }
  }

  private async tickOne(c: Challenge, p: Participant, period: number, existing?: Verification) {
    const combined = await this.runAdapters(c, p, periodStart(c, period), new Date(), period);
    if (combined.kind !== 'result' || combined.result.outcome !== 'verified') return;
    const row =
      existing ?? this.verifications.create({ participantId: p.id, challengeId: c.id, userId: p.userId, period, provider: c.providers[0], state: 'pending', attempts: 0 });
    await this.verifiedOrReview(c, p, row, combined.result);
  }

  // ---------- count challenges ----------

  private async runCounts() {
    const now = new Date();
    const list = await this.challenges.findBy({ status: In(['live', 'settling']), mode: 'count' });
    for (const c of list) {
      const ended = now >= c.endsAt;
      const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
      const last = c.periodCount - 1;
      for (const p of ps) {
        const final = ended ? await this.verifications.findOneBy({ participantId: p.id, period: last }) : null;
        if (final && ['verified', 'failed', 'disputed', 'excused'].includes(final.state)) continue;
        if (final?.nextAttemptAt && final.nextAttemptAt > now) continue;
        const fresh = !p.progressCheckedAt || now.getTime() - p.progressCheckedAt.getTime() > (PROGRESS_EVERY[c.providers[0]] ?? 30 * MIN);
        if (!ended && !fresh) continue;
        await this.countOne(c, p, ended, final ?? undefined).catch((e) => this.log.error(`count ${p.id}`, e instanceof Error ? e.stack : e));
      }
    }
  }

  /** Runs the day and count checks now, the same pass the 5-minute cron runs, for every provider. */
  async checkNow() {
    await this.runDays();
    await this.runCounts();
  }

  /**
   * Re-reads live progress now for every active participant in every live count challenge, all
   * providers, ignoring the usual refresh interval. Only progress is written: no day or final
   * decision is made here, so this can't change anyone's result.
   */
  async refreshProgressNow() {
    const now = new Date();
    const list = await this.challenges.findBy({ status: In(['live', 'settling']), mode: 'count' });
    const jobs: { c: Challenge; p: Participant }[] = [];
    for (const c of list) {
      if (now >= c.endsAt) continue;
      const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
      for (const p of ps) jobs.push({ c, p });
    }
    // Batched and staggered: five at a time, a pause between batches, so provider APIs aren't hit at once.
    await inBatches(jobs, PING_BATCH, PING_PAUSE_MS, ({ c, p }) =>
      this.countOne(c, p, false).catch((e) => this.log.error(`refresh ${p.id}`, e instanceof Error ? e.stack : e)),
    );
    return { challenges: list.length, participants: jobs.length };
  }

  /**
   * Read-only check for the 5-hour ping: asks a single-provider day challenge's adapter whether the
   * current period already verifies. Writes nothing; the day's real decision is still made at the end.
   */
  async probeToday(c: Challenge, p: Participant, period: number): Promise<boolean> {
    if (c.providers.length !== 1) return false;
    const key = c.providers[0];
    const adapter = this.adapters.get(key);
    if (!adapter) return false;
    try {
      const ctx = await this.context(c, p, key, periodStart(c, period), new Date(), period);
      return (await adapter.day(ctx)).outcome === 'verified';
    } catch {
      return false;
    }
  }

  private async countOne(c: Challenge, p: Participant, ended: boolean, existing?: Verification) {
    const key = c.providers[0];
    const adapter = this.adapters.get(key)!;
    const now = new Date();
    const to = ended ? c.endsAt : now;
    const started = Date.now();
    let total: number | null = null;
    let evidence: Record<string, unknown> = {};
    let unavailableReason: string | null = null;
    try {
      const r = await adapter.count(await this.context(c, p, key, c.startsAt, to, null));
      this.health.record(key, true, Date.now() - started);
      total = r.total;
      evidence = { ...r.evidence, fingerprints: r.fingerprints ?? [] };
      await this.participants.update({ id: p.id }, { progress: r.total, progressCheckedAt: now, ...(r.baselinePatch ? { baseline: { ...p.baseline, ...r.baselinePatch } as never } : {}) });
    } catch (e) {
      if (e instanceof ProviderUnavailable) this.health.record(key, false, Date.now() - started);
      unavailableReason = e instanceof Error ? e.message : 'error';
    }
    if (!ended) return;

    // The challenge is over: decide the final result on the last period.
    const last = c.periodCount - 1;
    const row = existing ?? this.verifications.create({ participantId: p.id, challengeId: c.id, userId: p.userId, period: last, provider: key, state: 'pending', attempts: 0 });
    row.attempts = (row.attempts ?? 0) + 1;
    const target = c.targetCount ?? 1;
    if (total === null) {
      const first = row.firstUnavailableAt ?? now;
      if (now.getTime() - first.getTime() >= this.graceMs) return this.decide(c, p, row, 'excused', `${PROVIDER_LABELS[key]} couldn't be reached to confirm your total`, { reason: unavailableReason });
      return this.save(row, { state: 'unavailable', firstUnavailableAt: first, detail: `Confirming your final total with ${PROVIDER_LABELS[key]}`, nextAttemptAt: new Date(now.getTime() + BACKOFF[Math.min(row.attempts - 1, BACKOFF.length - 1)]) });
    }
    if (['camera', 'health', 'photo', 'friends', 'checkin'].includes(key) && (await this.proofs.existsBy({ participantId: p.id, status: 'pending_review' }))) {
      return this.save(row, { state: 'pending', detail: 'Waiting for proof reviews before the final count', nextAttemptAt: new Date(now.getTime() + 15 * MIN) });
    }
    if (total >= target) return this.decide(c, p, row, 'verified', `Reached ${total} of ${target} ${c.countUnit ?? ''}`.trim(), evidence);
    if (await this.health.overlapsOutage(key, new Date(c.endsAt.getTime() - 86_400_000), c.endsAt)) {
      return this.decide(c, p, row, 'excused', `${PROVIDER_LABELS[key]} had problems at the finish, so this can't count against you`, evidence);
    }
    return this.decide(c, p, row, 'failed', `Reached ${total} of ${target} ${c.countUnit ?? ''}`.trim(), evidence);
  }

  // ---------- decisions ----------

  /**
   * A verified day that looks gamed (a big paste, or code matching another member's) waits for
   * the host, who can confirm or reject it. If they don't look in time it counts, with a risk
   * signal for Stake-Sync. In a 1-on-1 the host is the other side, so it's never held for them.
   */
  private async verifiedOrReview(c: Challenge, p: Participant, row: Verification, r: DayResult) {
    let reason = r.review;
    const code = (r.fingerprints ?? []).filter((f) => f.startsWith('ghc:'));
    if (!reason && code.length) {
      const copy = await this.verifications
        .createQueryBuilder('v')
        .where("v.challenge_id = :cid AND v.user_id != :uid AND v.state = 'verified' AND (v.evidence->'fingerprints') ?| :fps", { cid: c.id, uid: p.userId, fps: code })
        .getOne();
      if (copy) reason = 'Some of this code matches what another member already pushed';
    }
    if (!reason || row.evidence?.hostApproved) return this.decide(c, p, row, 'verified', r.detail, { ...(r.evidence ?? {}), ...(row.evidence?.hostApproved ? { hostApproved: true } : {}) }, r);
    const deadline = this.proofService.reviewDeadline(c, row.period);
    if (isDuel(c) || new Date() >= deadline) {
      await this.risk.addSignal(p.userId, 'implausible_activity', `${c.title}, day ${row.period + 1}: ${reason}`.slice(0, 500), 10, `review:${row.id}`);
      return this.decide(c, p, row, 'verified', `${r.detail}. Flagged: ${reason}`, r.evidence ?? {}, r);
    }
    const first = typeof row.evidence?.review !== 'string';
    await this.save(row, { state: 'pending', detail: `Waiting for the host to look: ${reason}`, evidence: { ...(r.evidence ?? {}), fingerprints: r.fingerprints ?? [], review: reason }, nextAttemptAt: deadline });
    if (first) {
      const who = await this.participants.manager.findOneBy(User, { id: p.userId });
      await this.notifications.notify(c.creatorId, {
        kind: 'activity',
        title: 'A day needs your review',
        body: `${who?.name ?? 'A member'}, day ${row.period + 1} of ${c.title}: ${reason}.`,
        href: `/c/${c.slug}?tab=submissions`,
        dedupeKey: `review:${row.id}`,
      });
    }
    return row;
  }

  /**
   * The host's call on a held day. Confirming re-runs the check straight away so it's saved with
   * its full evidence; rejecting makes it a miss the member can dispute.
   */
  async hostDecide(userId: string, checkId: string, approve: boolean, reason?: string) {
    const row = await this.verifications.findOneBy({ id: checkId });
    if (!row || row.state !== 'pending' || typeof row.evidence?.review !== 'string') throw new AppError('not_in_review', 'This day isn’t waiting for a review.', HttpStatus.CONFLICT);
    if (row.userId === userId) throw new AppError('own_result', 'You can’t review your own day.', HttpStatus.FORBIDDEN);
    const c = await this.challenges.findOneByOrFail({ id: row.challengeId });
    if (!(await this.proofService.hosts(c, userId))) throw new AppError('forbidden', 'Only the challenge host can review this day.', HttpStatus.FORBIDDEN);
    const p = await this.participants.findOneByOrFail({ id: row.participantId });
    if (approve) {
      await this.save(row, { evidence: { ...row.evidence, hostApproved: true }, nextAttemptAt: new Date() });
      await this.checkDay(c, p, row.period, row);
    } else {
      await this.decide(c, p, row, 'failed', `The host didn’t accept this day: ${reason?.trim() || String(row.evidence.review)}. You can dispute it.`, { ...row.evidence, hostRejected: true });
    }
    return { ok: true };
  }

  private async save(row: Verification, patch: Partial<Verification>) {
    Object.assign(row, patch);
    return this.verifications.save(row);
  }

  async decide(c: Challenge, p: Participant, row: Verification, state: 'verified' | 'failed' | 'excused', detail: string, evidence: Record<string, unknown>, r?: DayResult) {
    const fingerprints = r?.fingerprints ?? (evidence.fingerprints as string[] | undefined) ?? [];
    const outcome = state === 'verified' ? 'verified' : state === 'failed' ? 'missed' : 'excused';
    await this.save(row, {
      state,
      detail: detail.slice(0, 300),
      evidence: { ...evidence, fingerprints },
      units: r?.units ?? row.units,
      decidedAt: new Date(),
      nextAttemptAt: null,
      chainOutcome: outcome,
      chainStatus: c.onChain ? 'queued' : 'none',
      chainError: null,
    });
    if (r?.baselinePatch && Object.keys(r.baselinePatch).length) {
      await this.participants.update({ id: p.id }, { baseline: { ...p.baseline, ...r.baselinePatch } as never });
      Object.assign(p.baseline, r.baselinePatch);
    }
    await this.recount(p.id);
    if (state === 'verified' && fingerprints.length) await this.checkReuse(row, fingerprints);
    this.events.emit(Events.PeriodDecided, { verificationId: row.id, participantId: p.id, challengeId: c.id, userId: p.userId, period: row.period, state } satisfies PeriodDecidedEvent);
    return row;
  }

  /** Counters always come from the rows, so they can't drift. Disputed days count as missed until resolved, like on-chain. */
  async recount(participantId: string) {
    const rows: { state: ProofState; n: string }[] = await this.verifications
      .createQueryBuilder('v')
      .select('v.state', 'state')
      .addSelect('COUNT(*)', 'n')
      .where('v.participant_id = :participantId', { participantId })
      .groupBy('v.state')
      .getRawMany();
    const n = (s: ProofState) => Number(rows.find((r) => r.state === s)?.n ?? 0);
    const missed = n('failed') + n('disputed');
    await this.participants.update({ id: participantId }, { verifiedCount: n('verified'), missedCount: missed, excusedCount: n('excused') });
    await this.strikeOut(participantId, missed);
  }

  /**
   * No-stake day-by-day challenges have no penalty to pay, so a miss past the allowed ones takes
   * you out: checks stop and you settle as not completed. A won dispute brings you back.
   */
  private async strikeOut(participantId: string, missed: number) {
    const p = await this.participants.findOne({ where: { id: participantId }, relations: { challenge: true } });
    const c = p?.challenge;
    // Someone who left stays out, even if a dispute is won later.
    if (!p || !c || p.settled || p.leftAt || c.stakeMode !== 'none' || c.mode !== 'days') return;
    const out = missed > c.periodCount - c.requiredPeriods;
    if (out && p.status === 'active') await this.participants.update({ id: p.id, status: 'active' }, { status: 'failed' });
    else if (!out && p.status === 'failed') await this.participants.update({ id: p.id, status: 'failed', settled: false }, { status: 'active' });
  }

  /** The same commit, transaction, program or photo used as proof by two accounts (PRD §11). */
  private async checkReuse(row: Verification, fingerprints: string[]) {
    const others = await this.verifications
      .createQueryBuilder('v')
      .where("v.user_id != :userId AND v.state = 'verified' AND (v.evidence->'fingerprints') ?| :fps", { userId: row.userId, fps: fingerprints })
      .limit(5)
      .getMany();
    for (const o of others) {
      await this.risk.addSignal(row.userId, 'duplicate_proof', 'Used the same proof as another account', 40, `dup:${row.id}:${o.id}`, o.userId);
      await this.risk.addSignal(o.userId, 'duplicate_proof', 'Another account submitted the same proof', 25, `dup:${o.id}:${row.id}`, row.userId);
    }
  }

  /**
   * Settlement may only start once every participant has a final result for every period (every
   * non-frozen day, or the final total). Without this, a period nobody checked would silently
   * count as completed.
   */
  async isComplete(c: Challenge) {
    const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
    if (!ps.length) return true;
    const decided = await this.verifications
      .createQueryBuilder('v')
      .select('v.participant_id', 'pid')
      .addSelect('COUNT(*)::int', 'n')
      .where("v.challenge_id = :id AND v.state IN ('verified', 'failed', 'excused')", { id: c.id })
      .andWhere(c.mode === 'count' ? 'v.period = :last' : '1=1', { last: c.periodCount - 1 })
      .groupBy('v.participant_id')
      .getRawMany<{ pid: string; n: number }>();
    const done = new Map(decided.map((d) => [d.pid, d.n]));
    return ps.every((p) => {
      if (c.mode === 'count') return (done.get(p.id) ?? 0) >= 1;
      const frozen = p.freezeFrom === null ? 0 : Math.max(0, Math.min(c.freezePeriods, c.periodCount - p.freezeFrom));
      return (done.get(p.id) ?? 0) >= c.periodCount - frozen;
    });
  }

  /** Called by disputes: a moderator's decision replaces the day's result. */
  async applyDisputeDecision(verificationId: string, upheld: boolean, note: string) {
    const row = await this.verifications.findOneByOrFail({ id: verificationId });
    await this.save(row, { state: upheld ? 'verified' : 'failed', detail: note.slice(0, 300), decidedAt: new Date() });
    await this.recount(row.participantId);
    return row;
  }

  async markDisputed(verificationId: string) {
    const row = await this.verifications.findOneByOrFail({ id: verificationId });
    await this.save(row, { state: 'disputed' });
    await this.recount(row.participantId);
  }

  async declareOutage(adminId: string, provider: ProviderKey, from: Date, to: Date | null, reason: string) {
    const res = await this.health.declare(adminId, provider, from, to, reason);
    const rows = res.protectedIds.length ? await this.verifications.findBy({ id: In(res.protectedIds) }) : [];
    for (const pid of new Set(rows.map((r) => r.participantId))) await this.recount(pid);
    return { id: res.incident.id, provider: res.incident.provider, startsAt: res.incident.startsAt, endsAt: res.incident.endsAt, protected: rows.length };
  }

  // ---------- reconnecting ----------

  @OnEvent(Events.AccountLinked, { async: true, promisify: true })
  onLinked(e: LinkedEvent) {
    return this.recheckAfterReconnect(e.userId, e.provider);
  }

  @OnEvent(Events.AccountRefreshed, { async: true, promisify: true })
  onRefreshed(e: AccountRefreshedEvent) {
    return this.recheckAfterReconnect(e.userId, e.provider);
  }

  /** Solana challenges check the person's linked wallet, so linking one counts as reconnecting. */
  @OnEvent(Events.WalletLinked, { async: true, promisify: true })
  onWallet(e: WalletLinkedEvent) {
    return e.kind === 'external' ? this.recheckAfterReconnect(e.userId, 'solana') : undefined;
  }

  /**
   * After a reconnect, every past day that waited on the connection gets checked again straight
   * away: days still waiting, and days failed only because we couldn't check them. A failed day
   * already recorded on-chain stays failed; disputes handle those.
   */
  async recheckAfterReconnect(userId: string, provider: string) {
    const ps = await this.participants.find({ where: { userId, status: In(['active', 'failed']), settled: false }, relations: { challenge: true } });
    const ids = ps.filter((p) => ['live', 'settling'].includes(p.challenge!.status) && p.challenge!.providers.includes(provider as ProviderKey)).map((p) => p.id);
    if (!ids.length) return;
    const fresh = { nextAttemptAt: null, firstUnavailableAt: null, attempts: 0 };
    await this.verifications.update({ participantId: In(ids), state: 'unavailable' }, fresh);
    const reopened = await this.verifications.update(
      { participantId: In(ids), state: 'failed', detail: Like(`${NO_CONNECTION}%`), chainStatus: In(['queued', 'none']) },
      { ...fresh, state: 'pending', detail: 'Checking again now that you’ve reconnected', decidedAt: null, chainOutcome: null, chainStatus: 'none', chainError: null },
    );
    if (reopened.affected) for (const id of ids) await this.recount(id);
    this.log.log(`Rechecking ${provider} days for ${userId} after reconnect (${reopened.affected ?? 0} reopened)`);
    void this.tick();
  }

  // ---------- start-of-challenge snapshot ----------

  @OnEvent(Events.ChallengeStarted, { async: true, promisify: true })
  async onStart(e: ChallengeEvent) {
    const c = await this.challenges.findOneBy({ id: e.challengeId });
    if (!c) return;
    const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
    for (const p of ps) {
      let baseline = { ...p.baseline };
      for (const key of c.providers) {
        const a = this.adapters.get(key)!;
        if (!a.baseline) continue;
        try {
          baseline = { ...baseline, ...(await a.baseline(await this.context(c, p, key, c.startsAt, c.startsAt, null))) };
        } catch (err) {
          this.log.warn(`Baseline for ${p.id}/${key} failed: ${errMsg(err)}`);
        }
      }
      await this.participants.update({ id: p.id }, { baseline: baseline as never });
    }
  }
}

class MissingConnection extends Error {
  constructor(provider: string) {
    super(`${provider} not connected`);
  }
}
