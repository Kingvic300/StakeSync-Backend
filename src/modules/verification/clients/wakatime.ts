import { fetchJson } from '../../../common/http.js';

// WakaTime's free plan includes API access to recent coding activity, enough for daily checks.

/** Seconds of tracked coding per day (YYYY-MM-DD, in the person's WakaTime timezone). */
export async function wakatimeDailySeconds(token: string, start: string, end: string) {
  const res = await fetchJson<{ data: { grand_total: { total_seconds: number }; range: { date: string } }[] }>(
    `https://wakatime.com/api/v1/users/current/summaries?${new URLSearchParams({ start, end })}`,
    { headers: { Authorization: `Bearer ${token}` }, provider: 'wakatime' },
  );
  return new Map(res.data.map((d) => [d.range.date, d.grand_total.total_seconds]));
}

/**
 * One day's tracked time and which editors it came from. Time sent by a script rather than an
 * editor plugin usually shows up as "Unknown Editor" (or no editor at all).
 */
export async function wakatimeDay(token: string, date: string) {
  const res = await fetchJson<{ data: { grand_total: { total_seconds: number }; editors?: { name: string; total_seconds: number }[] }[] }>(
    `https://wakatime.com/api/v1/users/current/summaries?${new URLSearchParams({ start: date, end: date })}`,
    { headers: { Authorization: `Bearer ${token}` }, provider: 'wakatime' },
  );
  const d = res.data[0];
  const seconds = d?.grand_total.total_seconds ?? 0;
  const editors = d?.editors ?? [];
  const unknown = editors.filter((e) => !e.name || /unknown/i.test(e.name)).reduce((s, e) => s + e.total_seconds, 0);
  return { seconds, editors: editors.map((e) => e.name), unknownShare: seconds ? unknown / seconds : 0 };
}
