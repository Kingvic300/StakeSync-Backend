import { Injectable } from '@nestjs/common';
import { steamAchievements } from '../clients/steam.js';
import { todoistCompleted } from '../clients/todoist.js';
import { twitchStreams } from '../clients/twitch.js';
import { youtubeUploads } from '../clients/youtube.js';
import { plural, type AdapterContext, type CountResult, type DayResult, type VerificationAdapter } from './adapter.js';

/** Uploads (videos and Shorts) to the person's channel, from YouTube's feed of the latest 15. */
@Injectable()
export class YoutubeAdapter implements VerificationAdapter {
  readonly key = 'youtube' as const;

  private async uploads(ctx: AdapterContext) {
    const all = await youtubeUploads(ctx.externalId!);
    return all.filter((v) => v.publishedAt >= ctx.from && v.publishedAt < ctx.to);
  }

  async day(ctx: AdapterContext): Promise<DayResult> {
    const min = ctx.challenge.verificationConfig.youtube?.minUploads ?? 1;
    const vids = await this.uploads(ctx);
    if (vids.length >= min) {
      return { outcome: 'verified', detail: `${plural(vids.length, 'upload')}: ${vids.slice(0, 2).map((v) => v.title).join(', ')}`, evidence: { videos: vids }, fingerprints: vids.map((v) => `yt:${v.id}`), units: vids.length };
    }
    return { outcome: 'failed', detail: `${vids.length} of ${plural(min, 'upload')} on YouTube` };
  }

  async count(ctx: AdapterContext): Promise<CountResult> {
    // The feed only reaches back 15 uploads, so totals are kept as they're seen.
    const seen = new Set((ctx.participant.baseline.youtubeSeen as string[] | undefined) ?? []);
    for (const v of await this.uploads(ctx)) seen.add(v.id);
    return { total: seen.size, detail: plural(seen.size, 'upload'), baselinePatch: { youtubeSeen: [...seen].slice(-1000) } };
  }
}

/** Past broadcasts on Twitch: minutes streamed that started during the day. */
@Injectable()
export class TwitchAdapter implements VerificationAdapter {
  readonly key = 'twitch' as const;

  async day(ctx: AdapterContext): Promise<DayResult> {
    const min = ctx.challenge.verificationConfig.twitch?.minMinutes ?? 60;
    const streams = await twitchStreams(ctx.externalId!, ctx.from, ctx.to);
    const total = streams.reduce((s, v) => s + v.minutes, 0);
    if (total >= min) return { outcome: 'verified', detail: `${total} minutes streamed`, evidence: { streams }, fingerprints: streams.map((v) => `tw:${v.id}`), units: total };
    return { outcome: 'failed', detail: `${total} of ${min} minutes streamed on Twitch`, evidence: { streams } };
  }

  async count(ctx: AdapterContext): Promise<CountResult> {
    const streams = await twitchStreams(ctx.externalId!, ctx.from, ctx.to);
    const hours = Math.floor(streams.reduce((s, v) => s + v.minutes, 0) / 60);
    return { total: hours, detail: `${plural(hours, 'hour')} streamed` };
  }
}

/** New achievements in the host's chosen Steam game; ones unlocked before joining never count. */
@Injectable()
export class SteamAdapter implements VerificationAdapter {
  readonly key = 'steam' as const;

  private appId(ctx: AdapterContext) {
    return ctx.challenge.verificationConfig.steam!.appId;
  }

  async baseline(ctx: AdapterContext) {
    const r = await steamAchievements(ctx.externalId!, this.appId(ctx));
    return { steamUnlocked: r.unlocked.map((a) => a.name) };
  }

  private async fresh(ctx: AdapterContext) {
    const before = new Set((ctx.participant.baseline.steamUnlocked as string[] | undefined) ?? []);
    const r = await steamAchievements(ctx.externalId!, this.appId(ctx));
    return { game: r.game, list: r.unlocked.filter((a) => !before.has(a.name)) };
  }

  async day(ctx: AdapterContext): Promise<DayResult> {
    const { game, list } = await this.fresh(ctx);
    const today = list.filter((a) => a.at >= ctx.from && a.at < ctx.to);
    if (today.length) return { outcome: 'verified', detail: `${plural(today.length, 'achievement')} in ${game}`, evidence: { achievements: today }, units: today.length };
    return { outcome: 'failed', detail: `No new achievements in ${game}` };
  }

  async count(ctx: AdapterContext): Promise<CountResult> {
    const { game, list } = await this.fresh(ctx);
    return { total: list.length, detail: `${plural(list.length, 'achievement')} in ${game}` };
  }
}

/** Tasks completed in Todoist during the day. */
@Injectable()
export class TodoistAdapter implements VerificationAdapter {
  readonly key = 'todoist' as const;

  async day(ctx: AdapterContext): Promise<DayResult> {
    const min = ctx.challenge.verificationConfig.todoist?.minTasks ?? 3;
    const done = await todoistCompleted(ctx.token!, ctx.from, ctx.to);
    if (done.length >= min) return { outcome: 'verified', detail: `${plural(done.length, 'task')} done`, evidence: { tasks: done.slice(0, 20).map((t) => t.content.slice(0, 80)) }, units: done.length };
    return { outcome: 'failed', detail: `${done.length} of ${plural(min, 'task')} done in Todoist` };
  }

  async count(ctx: AdapterContext): Promise<CountResult> {
    const done = await todoistCompleted(ctx.token!, ctx.from, ctx.to);
    return { total: done.length, detail: plural(done.length, 'task') + ' done' };
  }
}
