import { Injectable } from '@nestjs/common';
import { localDate } from '../../challenges/schedule.js';
import { duolingoProfileOrReconnect } from '../clients/duolingo.js';
import type { AdapterContext, CountResult, DayResult, VerificationAdapter } from './adapter.js';

/**
 * Language practice. Duolingo's public profile has no per-day history, so a day counts when the
 * streak was extended that day and total XP grew by the minimum since the last verified day. The
 * XP check stops a streak freeze from counting as practice.
 */
@Injectable()
export class DuolingoAdapter implements VerificationAdapter {
  readonly key = 'duolingo' as const;

  async baseline(ctx: AdapterContext) {
    const p = await duolingoProfileOrReconnect(ctx.account!);
    return { duolingoXp: p.totalXp, duolingoLastXp: p.totalXp, takenAt: new Date().toISOString() };
  }

  async day(ctx: AdapterContext): Promise<DayResult> {
    const min = ctx.challenge.verificationConfig.duolingo?.minXp ?? 10;
    const p = await duolingoProfileOrReconnect(ctx.account!);
    const date = localDate(ctx.from, ctx.challenge.timezone);
    const last = (ctx.participant.baseline.duolingoLastXp as number | undefined) ?? p.totalXp;
    const gained = Math.max(0, p.totalXp - last);
    const practised = p.streakEnd !== null && p.streakEnd >= date;
    if (practised && gained >= min) {
      return {
        outcome: 'verified',
        detail: `${gained} XP on Duolingo, ${p.streak}-day streak`,
        evidence: { date, totalXp: p.totalXp, gained, streak: p.streak },
        units: gained,
        baselinePatch: { duolingoLastXp: p.totalXp },
      };
    }
    return {
      outcome: 'failed',
      detail: practised ? `${gained} of ${min} XP on Duolingo` : 'No Duolingo practice that day',
      evidence: { date, totalXp: p.totalXp, gained, streakEnd: p.streakEnd },
    };
  }

  async count(ctx: AdapterContext): Promise<CountResult> {
    const p = await duolingoProfileOrReconnect(ctx.account!);
    const start = (ctx.participant.baseline.duolingoXp as number | undefined) ?? p.totalXp;
    const xp = Math.max(0, p.totalXp - start);
    return { total: xp, detail: `${xp} XP earned on Duolingo`, evidence: { now: p.totalXp, baseline: start } };
  }
}
