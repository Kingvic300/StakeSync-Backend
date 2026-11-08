import type { Challenge } from '../challenges/entities/challenge.entities.js';
import { periodEnd, periodStart } from '../challenges/schedule.js';
import type { ProofSubmission } from './entities/verification.entities.js';
import { plural } from '../../common/plural.js';

const HOUR = 3600_000;
/** Without a stored timezone the camera's clock could be up to 14 hours off UTC. */
const NO_ZONE_SLACK = 14 * HOUR;

/** One rule the proof was checked against, as the host and the participant see it. */
export interface RuleCheck {
  rule: string;
  ok: boolean;
  detail: string;
}

export interface AutoReview {
  passed: boolean;
  checks: RuleCheck[];
  at: string;
}

/** Facts read from the stored photo (the file isn't loaded here, so this stays pure). */
export interface ImageFacts {
  width: number;
  height: number;
  /** Mean standard deviation across colour channels: near 0 for a blank or solid image. */
  stdev: number;
}

/** Same limits as at submission: faster than this isn't humanly possible. */
const MAX_PACE = { pushups: 1.5, situps: 1.6, squats: 1.4 } as const;
const EXERCISE = { pushups: 'push-ups', situps: 'sit-ups', squats: 'squats' } as const;
const MIN_SIDE = 320;
const MIN_STDEV = 8;

const fmt = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/**
 * Checks a proof against the challenge's own rules when the host didn't review it in time.
 * Every rule must pass for the day to count; a failure names the rule, and the day can be disputed.
 * Photos can't be judged for content without a person, so this checks everything else about them.
 */
export function reviewAgainstRules(p: ProofSubmission, c: Challenge, image?: ImageFacts | null): AutoReview {
  const from = periodStart(c, p.period);
  const to = periodEnd(c, p.period);
  const day = p.period + 1;
  const inDay = (t: Date, early = 0, late = 2 * HOUR) => t.getTime() >= from.getTime() - early && t.getTime() <= to.getTime() + late;
  const checks: RuleCheck[] = [];

  checks.push({
    rule: `Sent during day ${day}`,
    ok: inDay(p.createdAt),
    detail: `Sent ${fmt(p.createdAt)}; day ${day} runs ${fmt(from)} to ${fmt(to)}`,
  });

  if (p.kind === 'photo' && p.payload?.media === 'video') {
    const secs = p.durationSec ?? 0;
    checks.push({ rule: 'Includes a video', ok: Boolean(p.fileKey), detail: p.fileKey ? 'Video stored' : 'No video was stored' });
    checks.push({ rule: 'Between 2 and 60 seconds long', ok: secs >= 2 && secs <= 60, detail: `${secs} seconds` });
    checks.push(
      p.takenAt
        ? { rule: `Recorded during day ${day}`, ok: inDay(p.takenAt, NO_ZONE_SLACK, NO_ZONE_SLACK), detail: `Recorded ${fmt(p.takenAt)} according to the video` }
        : { rule: `Recorded during day ${day}`, ok: true, detail: 'The video has no recording time, so the upload time is used' },
    );
  } else if (p.kind === 'photo') {
    checks.push({ rule: 'Includes a photo', ok: Boolean(p.fileKey), detail: p.fileKey ? 'Photo stored' : 'No photo was stored' });
    checks.push(
      p.takenAt
        ? { rule: `Taken during day ${day}`, ok: inDay(p.takenAt, NO_ZONE_SLACK, NO_ZONE_SLACK), detail: `Taken ${fmt(p.takenAt)} according to the photo` }
        : { rule: `Taken during day ${day}`, ok: true, detail: 'The photo has no capture time, so the upload time is used' },
    );
    if (image) {
      const side = Math.min(image.width, image.height);
      checks.push({ rule: 'Clear enough to see', ok: side >= MIN_SIDE, detail: `${image.width}×${image.height} pixels (needs at least ${MIN_SIDE} on the short side)` });
      checks.push({ rule: 'A real photo, not a blank image', ok: image.stdev >= MIN_STDEV, detail: image.stdev >= MIN_STDEV ? 'Has normal detail' : 'Almost a single colour' });
    } else if (p.fileKey) {
      checks.push({ rule: 'Clear enough to see', ok: false, detail: 'The photo couldn’t be opened' });
    }
    checks.push({ rule: 'Not a reused photo', ok: !p.flags.some((f) => /same as one of your earlier|match with a photo/.test(f)), detail: 'Compared with photos sent in the last 45 days' });
  }

  if (p.kind === 'camera') {
    const cfg = c.verificationConfig.camera ?? { exercise: 'pushups' as const, reps: 100 };
    const did = (p.payload.exercise as keyof typeof MAX_PACE | undefined) ?? 'pushups';
    checks.push({ rule: `Exercise is ${EXERCISE[cfg.exercise]}`, ok: did === cfg.exercise, detail: `Recorded ${EXERCISE[did] ?? did}` });
    const started = typeof p.payload.startedAt === 'string' ? new Date(p.payload.startedAt) : null;
    checks.push({
      rule: `Set done during day ${day}`,
      ok: Boolean(started && !Number.isNaN(started.getTime()) && inDay(started)),
      detail: started ? `Started ${fmt(started)}` : 'No start time recorded',
    });
    const recount = Number(p.payload.recount ?? 0);
    checks.push({ rule: 'Reps confirmed from the movement', ok: recount > 0, detail: `${plural(recount, 'rep')} counted from the movement trace` });
    const reps = p.value ?? 0;
    const secs = p.durationSec ?? 0;
    checks.push({
      rule: 'A humanly possible pace',
      ok: secs > 0 && reps / secs <= MAX_PACE[did],
      detail: secs > 0 ? `${plural(reps, 'rep')} in ${plural(secs, 'second')}` : 'No duration recorded',
    });
    const samples = Number(p.payload.samples ?? 0);
    checks.push({ rule: 'Enough movement recorded', ok: samples >= reps * 4, detail: `${plural(samples, 'sample')} for ${plural(reps, 'rep')}` });
  }

  if (p.kind === 'health') {
    const v = p.value ?? 0;
    const metric = c.verificationConfig.health?.metric ?? 'steps';
    const cap = metric === 'steps' ? 70_000 : 100_000;
    checks.push({ rule: 'A believable daily total', ok: v <= cap, detail: metric === 'steps' ? `${v.toLocaleString('en')} steps` : `${(v / 1000).toFixed(1)} km` });
  }

  return { passed: checks.every((x) => x.ok), checks, at: new Date().toISOString() };
}

const DAY_MS = 86_400_000;
const EDITORS = /photoshop|lightroom|snapseed|picsart|gimp|canva|facetune|pixlr|fotor|airbrush|meitu|vsco|remini|lensa/i;

const gap = (ms: number) => {
  const days = Math.round(ms / DAY_MS);
  return days >= 1 ? `${days} ${days === 1 ? 'day' : 'days'}` : `${Math.max(1, Math.round(ms / HOUR))} ${Math.round(ms / HOUR) === 1 ? 'hour' : 'hours'}`;
};

/**
 * Signs in a photo's metadata that it isn't from the day it's submitted for: taken earlier,
 * a capture time in the future, edited after it was taken, or saved by an editing app.
 * Each one is a flag: the photo is held for a person and reported as a possible fake.
 */
export function photoMetadataFlags(
  m: { takenAt: Date | null; modifiedAt: Date | null; zoned: boolean; software: string | null },
  w: { start: Date; end: Date; day: number; now: Date },
): string[] {
  const flags: string[] = [];
  const slack = m.zoned ? HOUR : NO_ZONE_SLACK;
  if (m.takenAt) {
    const early = w.start.getTime() - m.takenAt.getTime();
    if (early > slack) flags.push(`Photo taken ${m.takenAt.toUTCString().slice(5, 16)} according to its metadata, ${gap(early)} before day ${w.day}`);
    const ahead = m.takenAt.getTime() - w.now.getTime();
    if (ahead > slack) flags.push(`Its capture time is ${gap(ahead)} in the future, which usually means the metadata was edited`);
    if (m.modifiedAt && m.modifiedAt.getTime() - m.takenAt.getTime() > HOUR) {
      flags.push(`Edited ${gap(m.modifiedAt.getTime() - m.takenAt.getTime())} after it was taken`);
    }
  }
  if (m.software && EDITORS.test(m.software)) flags.push(`Saved by an editing app (${m.software.slice(0, 40)})`);
  return flags;
}

/** One sentence for the participant: what counted, or which rule failed. */
export function summarize(r: AutoReview) {
  const failed = r.checks.filter((x) => !x.ok);
  if (!failed.length) return 'Not reviewed by the host in time, so it was checked against the challenge rules and passed';
  return `Not reviewed by the host in time, and it didn’t pass the challenge rules: ${failed.map((x) => `${x.rule.toLowerCase()} (${x.detail})`).join('; ')}.`;
}
