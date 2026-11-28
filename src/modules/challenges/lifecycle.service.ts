import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, LessThanOrEqual, Repository, type EntityManager } from 'typeorm';
import { Events, type ChallengeEvent, type ParticipantEvent } from '../../common/events.js';
import { inBatches } from '../../common/batch.js';
import { toUsd } from '../../common/money.js';
import { completed, distribute, duelOutcome, forfeit, isDuel, penalty } from '../../common/settlement-math.js';
import { CreditsService } from '../credits/credits.service.js';
import { CreditEntry } from '../payments/entities/payment.entities.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { EscrowChain } from '../payments/chain/escrow-chain.js';
import { FeedItem } from '../community/entities/community.entities.js';
import { User } from '../users/entities/user.entities.js';
import { Verification } from '../verification/entities/verification.entities.js';
import { VerificationService } from '../verification/verification.service.js';
import { Challenge, Participant } from './entities/challenge.entities.js';
import { ParticipationService } from './participation.service.js';
import { reachedAt, standingCompare } from './standings.js';
import { currentPeriod, periodEnd, periodStart, settleAfter } from './schedule.js';
import { leetcodeQuestion } from '../verification/clients/leetcode.js';
import { assignedProblems } from '../verification/leetcode-assigned.js';

/** What a locked-in finisher gets back at the end: the stake less the penalty if every unverified day were missed. */
function stakeBack(c: Challenge, p: Participant): bigint {
  if (c.currency !== 'credits' || c.onChain || isDuel(c) || p.leftAt || p.stake <= 0n) return 0n;
  const done = c.mode === 'count' ? p.progress >= (c.targetCount ?? Infinity) : p.verifiedCount >= c.requiredPeriods;
  if (!done) return 0n;
  const worstMisses = Math.max(p.missedCount, c.periodCount - p.verifiedCount);
  const back = p.stake - penalty(p.stake, worstMisses, c.freeStrikes, c.penaltiesBps.map((b) => b / 100));
  return back > 0n ? back : 0n;
}

/** Moves challenges through open → live → settling → ended, and keeps ranks and reminders going. */
@Injectable()
export class LifecycleService {
  private readonly log = new Logger('Lifecycle');
  private running = false;

  constructor(
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Verification) private readonly verifications: Repository<Verification>,
    @InjectRepository(FeedItem) private readonly feed: Repository<FeedItem>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly participation: ParticipationService,
    private readonly verification: VerificationService,
    private readonly chain: EscrowChain,
    private readonly notifications: NotificationsService,
    private readonly credits: CreditsService,
    private readonly events: EventEmitter2,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.start();
      await this.expireUnfunded();
      await this.end();
      await this.settleOffChain();
      await this.sweepPendingJoins();
    } catch (e) {
      this.log.error('Lifecycle tick failed', e instanceof Error ? e.stack : e);
    } finally {
      this.running = false;
    }
  }

  private async start() {
    const due = await this.challenges.findBy({ status: 'open', startsAt: LessThanOrEqual(new Date()) });
    for (const c of due) {
      await this.challenges.update({ id: c.id }, { status: 'live' });
      this.events.emit(Events.ChallengeStarted, { challengeId: c.id } satisfies ChallengeEvent);
      const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
      await this.notifications.notifyMany(
        ps.map((p) => p.userId),
        { kind: 'starting', title: `${c.title} has started`, body: `Day 1 is today. ${c.requirement}.`, href: `/c/${c.slug}`, dedupeKey: `started:${c.id}`, email: true },
      );
    }
  }

  /** Escrow never got created before the start date: nobody could have paid, so close it quietly. */
  private async expireUnfunded() {
    const stale = await this.challenges.findBy({ status: 'pending_chain', startsAt: LessThanOrEqual(new Date()) });
    for (const c of stale) {
      await this.challenges.update({ id: c.id }, { status: 'cancelled' });
      await this.notifications.notify(c.creatorId, {
        kind: 'problem',
        title: `${c.title} couldn’t be set up in time`,
        body: 'We couldn’t create its escrow before the start date, so it was cancelled. Nobody was charged. You can create it again with a later start.',
        href: '/create',
        dedupeKey: `expired:${c.id}`,
      });
    }
  }

  private async end() {
    const done = await this.challenges.findBy({ status: 'live', endsAt: LessThanOrEqual(new Date()) });
    for (const c of done) {
      await this.challenges.update({ id: c.id }, { status: 'settling' });
      await this.returnStakes(c);
      await this.celebrateFinishers(c);
    }
  }

  /**
   * Credit challenges: people who already locked in a finish get their stake back the moment the
   * challenge ends. Only the winnings wait for the dispute window, because a won dispute changes the
   * split. The amount assumes every day that isn't verified counts as missed, so a later dispute can
   * only add to it; settlement pays whatever is left (see settleOffChain).
   */
  async returnStakes(c: Challenge) {
    if (c.currency !== 'credits' || c.onChain || isDuel(c)) return;
    const ps = await this.participants.findBy({ challengeId: c.id, status: 'active', settled: false });
    for (const p of ps) {
      const amount = stakeBack(c, p);
      if (amount <= 0n) continue;
      await this.credits.add(p.userId, 'payout', amount, `stakeback:${p.id}`, c.id, undefined, c.creditPool);
    }
  }

  /**
   * People who already locked in a finish hear it the moment the challenge ends (with confetti in the
   * app), not two days later when the dispute window closes. Only verified work counts here, so a
   * dispute can't take it back; payouts still wait for settlement. Same href as the settlement notice,
   * so the app celebrates once. 1-on-1s wait: who won isn't known until settlement.
   */
  async celebrateFinishers(c: Challenge) {
    if (isDuel(c)) return;
    const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
    const settles = settleAfter(c).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: c.timezone });
    for (const p of ps) {
      const done = !p.leftAt && (c.mode === 'count' ? p.progress >= (c.targetCount ?? Infinity) : p.verifiedCount >= c.requiredPeriods);
      if (!done) continue;
      await this.notifications.notify(p.userId, {
        kind: 'completed',
        title: `You completed ${c.title}`,
        body: `${stakeBack(c, p) > 0n ? `Your ${+toUsd(stakeBack(c, p)).toFixed(2)}-credit stake is back in your balance; any winnings land when results settle on ${settles}.` : p.stake > 0n ? `Your stake and any winnings land once results settle on ${settles}.` : `Results are final on ${settles}.`} It goes on your profile as a verified achievement.`,
        href: `/c/${c.slug}?finish=${p.id}`,
        dedupeKey: `finished:${p.id}`,
        rank: p.rank && p.rank >= 1 ? p.rank : undefined,
      });
    }
  }

  /**
   * No-money and credit challenges settle here, with the same rules the program uses. Each challenge
   * settles in one database transaction with its row locked: results, payouts and the "ended" status
   * commit together or not at all, so a crash can't leave finishers unpaid or split the pot over
   * only some of them (audit M2). Notifications go out after the commit.
   */
  private async settleOffChain() {
    const list = await this.challenges.findBy({ status: 'settling', onChain: false });
    for (const c of list) {
      // Catches up anything the end step missed (a crash, or a challenge that ended before this shipped).
      await this.returnStakes(c);
      if (new Date() < settleAfter(c)) continue;
      const open = await this.verifications.countBy({ challengeId: c.id, state: In(['pending', 'unavailable', 'disputed']) });
      if (open || !(await this.verification.isComplete(c))) continue;
      const settled = await this.challenges.manager.transaction(async (m) => {
        // Another run (or instance) settling the same challenge waits here, then finds it ended.
        const locked = await m.findOne(Challenge, { where: { id: c.id, status: 'settling' }, lock: { mode: 'pessimistic_write' } });
        if (!locked) return null;
        // 'failed' and unsettled: struck out of a no-stake challenge before the end.
        const ps = await m.findBy(Participant, { challengeId: c.id, status: In(['active', 'failed']), settled: false });
        if (isDuel(c)) return this.settleDuel(c, ps, m);
        let finishers = 0;
        let forfeited = 0n;
        const results: { p: Participant; done: boolean; pen: bigint }[] = [];
        for (const p of ps) {
          // Leaving early forfeits the stake, however the days went before.
          const done = !p.leftAt && completed(p.missedCount, c.periodCount, c.requiredPeriods);
          const pen = done ? penalty(p.stake, p.missedCount, c.freeStrikes, c.penaltiesBps.map((b) => b / 100)) : 0n;
          forfeited += forfeit(p.stake, done, pen);
          if (done) finishers++;
          results.push({ p, done, pen });
          await m.update(Participant, { id: p.id }, { settled: true, completed: done, penalty: pen, status: done ? 'completed' : 'failed' });
        }
        // Early-leave fees come off the top: the platform keeps them, and only the rest is split.
        const leaveFees = results.reduce((n, r) => n + (r.p.leftAt ? (r.p.leaveFee < r.p.stake ? r.p.leaveFee : r.p.stake) : 0n), 0n);
        const d = distribute(c.sponsorPool, forfeited - leaveFees, finishers, c.feeBps, c.forfeitsToFinishers);
        // Nobody finished: a credit sponsor pool goes back to whoever paid it (the organization fee is kept).
        if (c.currency === 'credits' && d.sponsorsReclaim && c.sponsorPool > 0n) await this.credits.refundSponsor(c.id, false, m);
        // Credits pay out straight into the balance; there's nothing to claim. Forfeits nobody wins are gone.
        if (c.currency === 'credits') {
          for (const { p, pen } of results.filter((r) => r.done)) {
            const payout = p.stake - pen + d.rewardPerFinisher;
            await m.update(Participant, { id: p.id }, { claimable: payout, claimed: true });
            // Part of it may have gone back when the challenge ended (returnStakes): pay the rest.
            const early = await m.findOneBy(CreditEntry, { ref: `stakeback:${p.id}` });
            const rest = payout - (early?.amount ?? 0n);
            if (rest > 0n) await this.credits.add(p.userId, 'payout', rest, `payout:${p.id}`, c.id, m, c.creditPool);
          }
        }
        await m.update(Challenge, { id: c.id }, { status: 'ended', settledAt: new Date(), finisherCount: finishers, rewardPerFinisher: d.rewardPerFinisher });
        return ps;
      });
      if (!settled) continue;
      for (const p of settled) {
        this.events.emit(Events.ParticipantSettled, { participantId: p.id, challengeId: c.id, userId: p.userId } satisfies ParticipantEvent);
      }
      this.events.emit(Events.ChallengeFinalized, { challengeId: c.id } satisfies ChallengeEvent);
    }
  }

  /**
   * Someone left a 1-on-1. It can't continue with one person, so it settles now with the usual 1-on-1
   * rules: the one who left loses their stake to the other, less the 20% fee. If nobody had accepted
   * yet, the stake goes back. Same transaction and row lock as normal settlement, so it runs once.
   */
  @OnEvent(Events.DuelForfeited, { async: true, promisify: true, suppressErrors: false })
  async onDuelForfeited(e: ParticipantEvent) {
    const settled = await this.challenges.manager.transaction(async (m) => {
      const c = await m.findOne(Challenge, { where: { id: e.challengeId, status: In(['open', 'live', 'settling']) }, lock: { mode: 'pessimistic_write' } });
      if (!c || !isDuel(c) || c.onChain) return null;
      const ps = await m.findBy(Participant, { challengeId: c.id, status: In(['active', 'failed']), settled: false });
      await this.settleDuel(c, ps, m);
      return { c, ps };
    });
    if (!settled) return;
    const { c, ps } = settled;
    for (const p of ps) this.events.emit(Events.ParticipantSettled, { participantId: p.id, challengeId: c.id, userId: p.userId } satisfies ParticipantEvent);
    this.events.emit(Events.ChallengeFinalized, { challengeId: c.id } satisfies ChallengeEvent);
    // The other person hears it straight away, with what they won.
    const other = ps.find((p) => p.userId !== e.userId);
    if (other) {
      const after = await this.challenges.manager.findOneBy(Participant, { id: other.id });
      const leaver = await this.users.findOneBy({ id: e.userId });
      const won = after ? after.claimable - after.stake : 0n;
      await this.notifications.notify(other.userId, {
        kind: 'reward',
        title: `You won ${c.title}`,
        body: `${leaver ? `@${leaver.handle}` : 'The other person'} forfeited, so the 1-on-1 has ended.${won > 0n ? ` You get your stake back plus ${toUsd(won).toFixed(2)} credits.` : ' Your stake is back.'}`,
        href: `/c/${c.slug}`,
        dedupeKey: `duel-forfeit:${c.id}`,
        rank: 1,
      });
    }
  }

  /**
   * A 1-on-1: whoever has more verified days (or more progress, in count mode) takes the other's
   * stake, less Stake-Sync's 20% of what they won. Same score: both get their stake back. Strikes
   * and penalties don't apply; it's head to head. Runs inside the caller's settlement transaction.
   */
  private async settleDuel(c: Challenge, ps: Participant[], m: EntityManager) {
    const score = (p: Participant) => (c.mode === 'days' ? p.verifiedCount : p.progress);
    const pay = async (p: Participant, payout: bigint, won: boolean) => {
      await m.update(Participant, { id: p.id }, { settled: true, completed: won, penalty: p.stake > payout ? p.stake - payout : 0n, status: won ? 'completed' : 'failed', claimable: payout, claimed: true });
      if (c.currency === 'credits' && payout > 0n) await this.credits.add(p.userId, 'payout', payout, `payout:${p.id}`, c.id, m, c.creditPool);
    };
    let winner: Participant | null = null;
    if (ps.length === 1) {
      // Nobody took the challenge up: the stake goes back.
      await pay(ps[0], ps[0].stake, true);
    } else if (ps.length === 2) {
      const [a, b] = ps;
      // Lost: left early, or short of the requirement (days missed too often, or count below target).
      const lost = (p: Participant) => {
        if (p.leftAt) return true;
        return c.mode === 'days' ? !completed(p.missedCount, c.periodCount, c.requiredPeriods) : p.progress < (c.targetCount ?? 1);
      };
      const r = duelOutcome(
        { score: score(a), stake: a.stake, left: Boolean(a.leftAt), lost: lost(a) },
        { score: score(b), stake: b.stake, left: Boolean(b.leftAt), lost: lost(b) },
      );
      winner = r.winner === null ? null : ps[r.winner];
      // Both lost: nobody wins, each takes back their stake less the fee. A draw counts as done for both.
      const bothLost = lost(a) && lost(b);
      const done = (p: Participant) => !bothLost && (r.winner === null ? !(a.leftAt && b.leftAt) : ps[r.winner] === p);
      await pay(a, r.payouts[0], done(a));
      await pay(b, r.payouts[1], done(b));
    }
    await m.update(Challenge, { id: c.id }, { status: 'ended', settledAt: new Date(), finisherCount: winner ? 1 : ps.length, rewardPerFinisher: 0n });
    return ps;
  }

  /** Wallet joins that were never signed: check the chain once, then let them go. */
  private async sweepPendingJoins() {
    const stale = await this.participants.find({ where: { status: 'pending', createdAt: LessThan(new Date(Date.now() - 20 * 60_000)) }, relations: { challenge: true }, take: 100 });
    for (const p of stale) {
      const c = p.challenge!;
      // The credits were taken but the join didn't finish: finish it rather than lose them.
      if (c.currency === 'credits' && (await this.credits.staked(`stake:${p.id}`))) {
        await this.participation.activate(c, p, null);
        continue;
      }
      if (c.onChain && p.wallet && c.challengePda) {
        const onChain = await this.chain.fetchParticipant(c.challengePda, p.wallet).catch(() => null);
        if (onChain) {
          p.stake = onChain.stake;
          p.joinFee = onChain.joinFee;
          await this.participation.activate(c, p, null);
          continue;
        }
      }
      await this.participants.delete({ id: p.id, status: 'pending' });
    }
  }

  // ---------- ranks, feed and reminders ----------

  @Cron(CronExpression.EVERY_10_MINUTES)
  async ranks() {
    const live = await this.challenges.findBy({ status: In(['live', 'settling']) });
    for (const c of live) {
      const ps = await this.participants.find({ where: { challengeId: c.id, status: In(['active', 'completed', 'failed']) } });
      const reached = c.mode === 'days' ? await reachedAt(this.participants.manager, c.id) : new Map<string, number>();
      const sorted = [...ps].sort(standingCompare(c.mode, reached));
      for (const [i, p] of sorted.entries()) {
        const rank = i + 1;
        if (p.rank === rank) continue;
        await this.participants.update({ id: p.id }, { previousRank: p.rank, rank });
        const prev = p.rank;
        if (prev && prev - rank >= 10) {
          await this.notifications.notify(p.userId, {
            kind: 'leaderboard',
            title: `You moved up ${prev - rank} places`,
            body: `${c.title}. You’re now #${rank}.`,
            href: `/c/${c.slug}`,
            dedupeKey: `rank:${c.id}:${new Date().toISOString().slice(0, 10)}`,
          });
        }
        if (prev && prev > 10 && rank <= 10 && ps.length > 20) {
          const u = await this.users.findOneBy({ id: p.userId });
          if (u?.privacy.showOnLeaderboards) {
            await this.feed
              .createQueryBuilder()
              .insert()
              .values({ challengeId: c.id, userId: p.userId, kind: 'rank', text: `${u.name.split(' ')[0]} moved into the top 10`, dedupeKey: `top10:${c.id}:${p.userId}` })
              .orIgnore()
              .execute();
          }
        }
      }
    }
  }

  /**
   * LeetCode challenges with set problems: each morning, everyone still in gets that day's
   * problems with links, in the app and by email. Runs during the first hours of each day.
   */
  @Cron(CronExpression.EVERY_30_MINUTES)
  async leetcodeDaily() {
    const live = await this.challenges.findBy({ status: 'live', mode: 'days' });
    const now = new Date();
    for (const c of live.filter((x) => x.verificationConfig.leetcode?.assigned)) {
      const p = currentPeriod(c, now);
      if (p === null || now.getTime() - periodStart(c, p).getTime() > 3 * 3600_000) continue;
      try {
        const slugs = await assignedProblems(c, p);
        if (!slugs) continue;
        const qs = await Promise.all(slugs.map((s) => leetcodeQuestion(s)));
        const list = qs.map((q) => `${q.title} (${q.difficulty}): ${q.url}`).join('\n');
        const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
        for (const part of ps) {
          await this.notifications.notify(part.userId, {
            kind: 'deadline',
            title: qs.length === 1 ? `Day ${p + 1} of ${c.durationDays}: ${qs[0].title}` : `Day ${p + 1} of ${c.durationDays}: ${qs.length} problems to solve`,
            body: `${c.title}. Solve ${qs.length === 1 ? 'this' : 'these'} on LeetCode today:\n${list}`,
            href: `/c/${c.slug}`,
            email: true,
            emailAction: 'Open the challenge',
            dedupeKey: `lcdaily:${c.id}:${p}`,
          });
        }
      } catch (e) {
        this.log.warn(`LeetCode daily for ${c.slug} failed: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  /** "Requirement approaching deadline" (PRD §25): once per day, a few hours before it closes. */
  @Cron(CronExpression.EVERY_30_MINUTES)
  async reminders() {
    const live = await this.challenges.findBy({ status: 'live', mode: 'days' });
    const now = new Date();
    for (const c of live) {
      const p = currentPeriod(c, now);
      if (p === null) continue;
      const left = periodEnd(c, p).getTime() - now.getTime();
      if (left > 4 * 3600_000 || left < 30 * 60_000) continue;
      const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
      const done = new Set((await this.verifications.findBy({ challengeId: c.id, period: p, state: 'verified' })).map((v) => v.participantId));
      for (const part of ps) {
        if (done.has(part.id)) continue;
        if (part.freezeFrom !== null && p >= part.freezeFrom && p < part.freezeFrom + c.freezePeriods) continue;
        const hours = Math.max(1, Math.round(left / 3600_000));
        await this.notifications.notify(part.userId, {
          kind: 'deadline',
          title: `Day ${p + 1} of ${c.durationDays} closes in about ${hours} hour${hours === 1 ? '' : 's'}`,
          body: `${c.title}. ${c.requirement.split(' on at least')[0]}.`,
          href: `/c/${c.slug}`,
          dedupeKey: `deadline:${c.id}:${p}`,
        });
      }
    }
  }

  /** Every 5 hours: re-read live progress from the providers, then update people who are behind (in the app). */
  @Cron('0 0 */5 * * *')
  async progressCheckIn() {
    try {
      await this.verification.refreshProgressNow();
    } catch (e) {
      this.log.warn(`Progress ping failed: ${e instanceof Error ? e.message : e}`);
    }
    await this.nudgeBehind(5, false, true);
  }

  /** Every 10 hours: the same nudge for people who are behind, also by email. */
  @Cron('0 0 */10 * * *')
  async progressEmail() {
    await this.nudgeBehind(10, true, false);
  }

  /**
   * Tells each active participant who isn't on track: count challenges below target, day challenges
   * whose current day isn't verified yet. One notice per person per window, so a window can't repeat it.
   */
  private async nudgeBehind(everyHours: number, email: boolean, probe: boolean) {
    const now = new Date();
    const window = Math.floor(now.getTime() / (everyHours * 3600_000));
    const live = await this.challenges.findBy({ status: 'live' });
    for (const c of live) {
      if (now >= c.endsAt) continue;
      const ps = await this.participants.findBy({ challengeId: c.id, status: 'active' });
      if (!ps.length) continue;
      const href = `/c/${c.slug}`;
      if (c.mode === 'count') {
        const target = c.targetCount ?? 1;
        for (const p of ps) {
          if (p.progress >= target) continue;
          await this.notifications.notify(p.userId, {
            kind: 'deadline',
            title: `${c.title}: ${target - p.progress} to go`,
            body: `You're at ${p.progress} of ${target}. ${c.requirement}.`,
            href,
            quiet: !email,
            email,
            emailAction: 'Open the challenge',
            dedupeKey: `nudge:${everyHours}:${c.id}:${p.id}:${window}`,
          });
        }
        continue;
      }
      const period = currentPeriod(c, now);
      if (period === null) continue;
      const done = new Set((await this.verifications.findBy({ challengeId: c.id, period, state: 'verified' })).map((v) => v.participantId));
      const hours = Math.max(1, Math.round((periodEnd(c, period).getTime() - now.getTime()) / 3600_000));
      const todo = ps.filter((p) => !done.has(p.id) && !(p.freezeFrom !== null && period >= p.freezeFrom && period < p.freezeFrom + c.freezePeriods));
      // The 5-hour ping re-reads each person's provider for today, batched and staggered, before anyone is nudged.
      const probed = new Set<string>();
      if (probe) {
        await inBatches(todo, 5, 2000, async (p) => {
          if (await this.verification.probeToday(c, p, period)) probed.add(p.id);
        });
      }
      for (const p of todo) {
        if (probed.has(p.id)) continue;
        await this.notifications.notify(p.userId, {
          kind: 'deadline',
          title: `${c.title}: day ${period + 1} of ${c.durationDays} isn't verified yet`,
          body: `${c.requirement}. Day ${period + 1} closes in about ${hours} hour${hours === 1 ? '' : 's'}.`,
          href,
          quiet: !email,
          email,
          emailAction: 'Open the challenge',
          dedupeKey: `nudge:${everyHours}:${c.id}:${p.id}:${window}`,
        });
      }
    }
  }

  @OnEvent(Events.PeriodDecided, { async: true, promisify: true })
  async onDecided(e: { challengeId: string; userId: string; period: number; state: string }) {
    if (e.state !== 'verified') return;
    const c = await this.challenges.findOneBy({ id: e.challengeId });
    const u = await this.users.findOneBy({ id: e.userId });
    if (!c || !u?.privacy.showOnLeaderboards || c.mode !== 'days') return;
    await this.feed
      .createQueryBuilder()
      .insert()
      .values({ challengeId: c.id, userId: u.id, kind: 'day', text: `${u.name.split(' ')[0]} completed Day ${e.period + 1}`, dedupeKey: `day:${c.id}:${u.id}:${e.period}` })
      .orIgnore()
      .execute();
    const count = await this.verifications.countBy({ challengeId: c.id, period: e.period, state: 'verified' });
    for (const m of [10, 50, 100, 250, 500, 1000, 5000]) {
      if (count === m) {
        await this.feed
          .createQueryBuilder()
          .insert()
          .values({ challengeId: c.id, kind: 'milestone', text: `${m} participants have completed day ${e.period + 1}`, dedupeKey: `milestone:${c.id}:${e.period}:${m}` })
          .orIgnore()
          .execute();
      }
    }
  }
}
