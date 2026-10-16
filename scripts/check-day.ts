/**
 * Runs the real Duolingo / Chess.com / Lichess day check for any username and date, without a
 * database or a challenge, and prints whether that day would count and why.
 *
 *   npx tsx scripts/check-day.ts chesscom hikaru 2026-10-13
 *   npx tsx scripts/check-day.ts lichess thibault --min 3 --rated --wins
 *   npx tsx scripts/check-day.ts duolingo luis --min 20 --tz Africa/Lagos
 *
 * Date defaults to today, timezone to Africa/Lagos. Duolingo has no per-day history, so the
 * first run saves an XP snapshot; do a lesson and run it again to see the day verify (pass
 * --reset to start over).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Challenge, Participant } from '../src/modules/challenges/entities/challenge.entities.js';
import type { AdapterContext, VerificationAdapter } from '../src/modules/verification/adapters/adapter.js';
import { ChesscomAdapter, LichessAdapter } from '../src/modules/verification/adapters/chess.adapter.js';
import { DuolingoAdapter } from '../src/modules/verification/adapters/duolingo.adapter.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith('--') && !['--min', '--tz'].includes(args[i - 1]));
const [provider, username, dateArg] = positional;

const adapters: Record<string, VerificationAdapter> = { duolingo: new DuolingoAdapter(), chesscom: new ChesscomAdapter(), lichess: new LichessAdapter() };
const adapter = adapters[provider];
if (!adapter || !username) {
  console.error('Usage: npx tsx scripts/check-day.ts <duolingo|chesscom|lichess> <username> [YYYY-MM-DD] [--tz Zone] [--min N] [--rated] [--wins] [--reset]');
  process.exit(1);
}

const timezone = opt('tz') ?? 'Africa/Lagos';
const min = opt('min') ? Number(opt('min')) : undefined;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
const date = dateArg ?? today;

/** Midnight of `date` in `timezone`, as an instant. */
function startOfDay(day: string, tz: string) {
  const guess = new Date(`${day}T00:00:00Z`);
  const shown = new Date(guess.toLocaleString('en-US', { timeZone: tz }));
  return new Date(guess.getTime() - (shown.getTime() - guess.getTime()));
}
const from = startOfDay(date, timezone);
const to = new Date(from.getTime() + 86_400_000);

const verificationConfig =
  provider === 'duolingo' ? { duolingo: { minXp: min ?? 10 } } : { [provider]: { minGames: min ?? 1, ratedOnly: flag('rated'), winsOnly: flag('wins') } };
const challenge = { timezone, verificationConfig, startsAt: from, periodSecs: 86_400 } as unknown as Challenge;

// Duolingo's check compares against the XP at the last verified day, kept here between runs.
const stateFile = join(tmpdir(), 'stakesync-check-day.json');
let state: Record<string, Record<string, unknown>> = {};
try {
  state = JSON.parse(readFileSync(stateFile, 'utf8')) as typeof state;
} catch {
  // first run
}
const key = `${provider}:${username.toLowerCase()}`;
const participant = { baseline: flag('reset') ? {} : (state[key] ?? {}) } as unknown as Participant;
const ctx: AdapterContext = { challenge, participant, from, to, account: username, proofs: [], now: new Date() };

if (provider === 'duolingo' && !state[key] && adapter.baseline) {
  state[key] = await adapter.baseline(ctx).catch((e: unknown) => {
    console.log(`\nNO RESULT: ${e instanceof Error && e.constructor.name === 'ProviderAuthError' ? 'account not found' : String(e)}`);
    process.exit(2);
  });
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(`Saved a Duolingo snapshot for ${username}: ${String(state[key].duolingoLastXp)} XP.`);
  console.log('Do a lesson, then run this again to see the day verify.');
  process.exit(0);
}

console.log(`${provider} · ${username} · ${date} (${timezone}) · ${JSON.stringify(verificationConfig)}`);
const r = await adapter.day(ctx).catch((e: unknown) => {
  // The engine treats these the same way: an outage excuses the day, a missing account needs a reconnect.
  const name = e instanceof Error ? e.constructor.name : '';
  const why = name === 'ProviderAuthError' ? 'account not found (would need a reconnect)' : name === 'ProviderUnavailable' ? `${provider} unreachable, the day would be excused: ${(e as Error).message}` : String(e);
  console.log(`\nNO RESULT: ${why}`);
  process.exit(2);
});
console.log(`\n${r.outcome.toUpperCase()}: ${r.detail}`);
if (r.evidence) console.log(JSON.stringify(r.evidence, null, 2).slice(0, 1500));
if (r.outcome === 'verified' && r.baselinePatch) {
  state[key] = { ...state[key], ...r.baselinePatch };
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}
