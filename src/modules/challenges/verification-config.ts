import { PublicKey } from '@solana/web3.js';
import { AppError } from '../../common/errors.js';
import type { VerificationConfig } from './entities/challenge.entities.js';

type Raw = Record<string, unknown>;

const bad = (what: string) => new AppError('invalid_verification', `Check the verification settings: ${what}.`);
const obj = (v: unknown): Raw | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : undefined);
const int = (v: unknown, min: number, max: number, what: string) => {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw bad(`${what} must be a whole number from ${min} to ${max}`);
  return v as number;
};
const bool = (v: unknown, what: string) => {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw bad(`${what} must be true or false`);
  return v;
};
const oneOf = <T extends string>(v: unknown, options: readonly T[], what: string) => {
  if (v === undefined) return undefined;
  if (!options.includes(v as T)) throw bad(`${what} must be one of ${options.join(', ')}`);
  return v as T;
};
const strip = <T extends Raw>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/**
 * Creators send verification settings as JSON. Only known fields with valid values are kept, so
 * nothing unexpected reaches provider URLs (a repo name goes into GitHub API paths) or the
 * rules document.
 */
export function sanitizeVerificationConfig(input: unknown): VerificationConfig {
  const c = obj(input) ?? {};
  const out: VerificationConfig = {};
  const gh = obj(c.github);
  if (gh) {
    const repo = gh.repo;
    if (repo !== undefined && (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) || repo.includes('..'))) {
      throw bad('GitHub repository must look like owner/name');
    }
    out.github = strip({
      minChangedLines: int(gh.minChangedLines, 1, 500, 'Minimum changed lines'),
      countPullRequests: bool(gh.countPullRequests, 'Count pull requests'),
      mergedOnly: bool(gh.mergedOnly, 'Merged only'),
      repo: repo as string | undefined,
    });
  }
  const sol = obj(c.solana);
  if (sol) {
    let programId: string | undefined;
    if (sol.programId !== undefined) {
      try {
        if (typeof sol.programId !== 'string') throw new Error('not a string');
        programId = new PublicKey(sol.programId).toBase58();
      } catch {
        throw bad('Program id must be a Solana address');
      }
    }
    // Missing fields fall back to defaults that depend on the challenge mode (see ChallengesService).
    out.solana = strip({
      cluster: oneOf(sol.cluster, ['mainnet-beta', 'devnet'] as const, 'Network'),
      activity: oneOf(sol.activity, ['deploy', 'transaction', 'program'] as const, 'Activity'),
      programId,
    }) as VerificationConfig['solana'];
    if (out.solana?.activity === 'program' && !programId) throw bad('choose the program people must use');
  }
  const lc = obj(c.leetcode);
  if (lc) {
    out.leetcode = strip({
      newOnly: bool(lc.newOnly, 'New problems only') ?? true,
      minDifficulty: oneOf(lc.minDifficulty, ['Easy', 'Medium', 'Hard'] as const, 'Minimum difficulty'),
      minMediumHard: int(lc.minMediumHard, 0, 1000, 'Medium/Hard minimum'),
    });
  }
  const cf = obj(c.codeforces);
  if (cf) out.codeforces = strip({ minRating: int(cf.minRating, 0, 4000, 'Minimum rating') });
  const wk = obj(c.wakatime);
  if (wk) out.wakatime = { minMinutes: int(wk.minMinutes, 5, 720, 'Minutes a day') ?? 30 };
  const cam = obj(c.camera);
  if (cam) {
    out.camera = {
      exercise: oneOf(cam.exercise, ['pushups', 'situps', 'squats'] as const, 'Exercise') ?? 'pushups',
      reps: int(cam.reps, 1, 2000, 'Reps') ?? 100,
    };
  }
  const h = obj(c.health);
  if (h) {
    out.health = {
      metric: oneOf(h.metric, ['steps', 'distance'] as const, 'Metric') ?? 'steps',
      threshold: int(h.threshold, 1, 200_000, 'Daily target') ?? 10_000,
    };
  }
  const ph = obj(c.photo);
  if (ph) {
    if (ph.instructions !== undefined && (typeof ph.instructions !== 'string' || ph.instructions.length > 300)) throw bad('Photo instructions must be under 300 characters');
    out.photo = { instructions: (ph.instructions as string | undefined)?.trim() || 'Show today’s progress clearly' };
  }
  return out;
}
