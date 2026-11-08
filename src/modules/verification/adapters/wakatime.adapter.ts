import { Injectable } from '@nestjs/common';
import { localDate } from '../../challenges/schedule.js';
import { wakatimeDailySeconds, wakatimeDay } from '../clients/wakatime.js';
import type { AdapterContext, CountResult, DayResult, VerificationAdapter } from './adapter.js';
import { plural } from '../../../common/plural.js';

/** With fair-play checks on, a day over this many minutes (14 hours) goes to the host. */
const FAIR_MAX_MINUTES = 14 * 60;

/** Tracked coding time. Harder to fake than commit counts, and a good partner to GitHub. */
@Injectable()
export class WakatimeAdapter implements VerificationAdapter {
  readonly key = 'wakatime' as const;

  async day(ctx: AdapterContext): Promise<DayResult> {
    const min = ctx.challenge.verificationConfig.wakatime?.minMinutes ?? 30;
    // Periods are calendar days in the challenge timezone; WakaTime reports days in the person's timezone.
    const date = localDate(ctx.from, ctx.challenge.timezone);
    const day = await wakatimeDay(ctx.token!, date);
    const minutes = Math.round(day.seconds / 60);
    if (minutes < min) return { outcome: 'failed', detail: `${minutes} of ${plural(min, 'minute')} of tracked coding`, evidence: { date, minutes } };
    // Fair play: a day nobody could really code, or time that didn't come from an editor, waits for the host.
    const review = !ctx.challenge.verificationConfig.strict
      ? undefined
      : minutes > FAIR_MAX_MINUTES
        ? `${plural(Math.round(minutes / 60), 'hour')} of coding tracked in one day`
        : day.unknownShare > 0.5
          ? 'Most of this time wasn’t tracked by a code editor'
          : undefined;
    return { outcome: 'verified', detail: `${plural(minutes, 'minute')} of tracked coding`, evidence: { date, minutes, editors: day.editors }, units: minutes, review };
  }

  async count(ctx: AdapterContext): Promise<CountResult> {
    const days = await wakatimeDailySeconds(ctx.token!, localDate(ctx.from, ctx.challenge.timezone), localDate(new Date(ctx.to.getTime() - 1), ctx.challenge.timezone));
    const hours = Math.floor([...days.values()].reduce((s, v) => s + v, 0) / 3600);
    return { total: hours, detail: `${plural(hours, 'hour')} of tracked coding` };
  }
}
