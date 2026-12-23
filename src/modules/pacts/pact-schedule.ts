import { localDate, zonedHour } from '../challenges/schedule.js';
import type { Pact, PactRhythm } from './entities/pact.entities.js';

/** Check-ins go out at this hour in the owner's timezone. */
const HOUR = 9;
const MIN_DAYS = 7;
const MAX_YEARS = 5;
/** A regular check-in this close to the deadline is skipped: the final one covers it. */
const SKIP_BEFORE_DEADLINE_DAYS = 3;

type Sched = Pick<Pact, 'startsOn' | 'deadline' | 'rhythm' | 'timezone'>;

export interface Occurrence {
  dueAt: Date;
  isFinal: boolean;
}

// Calendar dates are plain YYYY-MM-DD strings, which sort in date order.
const utc = (date: string) => {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
};
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const addDays = (date: string, n: number) => ymd(utc(date) + n * 86_400_000);
export const daysBetween = (from: string, to: string) => Math.round((utc(to) - utc(from)) / 86_400_000);

/** The same day of a later month, or that month's last day when it's shorter (Jan 31 → Feb 28). */
export function addMonths(date: string, n: number) {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return ymd(Date.UTC(y, m - 1 + n, Math.min(d, last)));
}

const step = (from: string, rhythm: PactRhythm, n: number) => (rhythm === 'monthly' ? addMonths(from, n) : addDays(from, n * (rhythm === 'weekly' ? 7 : 14)));

/** Earliest and latest deadline that can be picked today: a week and one full check-in period away, at least. */
export function deadlineRange(rhythm: PactRhythm, timezone: string, now = new Date()) {
  const today = localDate(now, timezone);
  const week = addDays(today, MIN_DAYS);
  const period = step(today, rhythm, 1);
  return { min: week > period ? week : period, max: addMonths(today, 12 * MAX_YEARS) };
}

/** Every check-in of a pact, in order. Always counted from the first day, so short months don't shift later ones. */
export function occurrences(p: Sched): Occurrence[] {
  const dates: string[] = [];
  for (let n = 1; ; n++) {
    const date = step(p.startsOn, p.rhythm, n);
    if (daysBetween(date, p.deadline) <= SKIP_BEFORE_DEADLINE_DAYS) break;
    dates.push(date);
  }
  return [...dates.map((d) => ({ dueAt: zonedHour(d, HOUR, p.timezone), isFinal: false })), { dueAt: zonedHour(p.deadline, HOUR, p.timezone), isFinal: true }];
}

export const nextAfter = (p: Sched, after: Date) => occurrences(p).find((o) => o.dueAt > after) ?? null;

/** The newest check-in due by `now`. After an outage only that one goes out, not a pile of old ones. */
export const latestDue = (p: Sched, now: Date) => occurrences(p).findLast((o) => o.dueAt <= now) ?? null;

export const daysLeft = (p: Pick<Pact, 'deadline' | 'timezone'>, now = new Date()) => Math.max(0, daysBetween(localDate(now, p.timezone), p.deadline));

export function validTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}
