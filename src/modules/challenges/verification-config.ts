import { PublicKey } from '@solana/web3.js';
import { AppError } from '../../common/errors.js';
import { POST_PLATFORMS, type PostPlatform } from '../verification/clients/posts.js';
import type { QuizQuestion, VerificationConfig } from './entities/challenge.entities.js';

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
  const strict = bool(c.strict, 'Fair-play checks');
  if (strict) out.strict = true;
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
      minCommits: int(gh.minCommits, 1, 20, 'Commits a day'),
      languages: list(gh.languages, 5, /^[A-Za-z+#.]{1,20}$/, 'Languages', (v) => GITHUB_LANGUAGES[v.toLowerCase()] !== undefined),
      paths: list(gh.paths, 5, /^[A-Za-z0-9_./-]{1,100}$/, 'Paths', (v) => !v.includes('..')),
      codeOnly: bool(gh.codeOnly, 'Code files only'),
      ownRepo: bool(gh.ownRepo, 'Each member uses their own repository'),
      pushedInWindow: bool(gh.pushedInWindow, 'Pushed during the day'),
      newFile: bool(gh.newFile, 'A new file each day'),
      reviewOver: int(gh.reviewOver, 50, 5000, 'Review pastes over'),
    });
    if (out.github?.ownRepo && out.github.repo) throw bad('choose one shared repository or let each member use their own, not both');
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
      assigned: oneOf(lc.assigned, ['daily', 'list'] as const, 'Problems'),
      schedule: lc.schedule === undefined ? undefined : problemSchedule(lc.schedule),
    });
    if (out.leetcode.assigned === 'list' && !out.leetcode.schedule) throw bad('add the problems for each day');
    if (out.leetcode.assigned !== 'list') delete out.leetcode.schedule;
  }
  const cf = obj(c.codeforces);
  if (cf) out.codeforces = strip({ minRating: int(cf.minRating, 0, 4000, 'Minimum rating') });
  const wk = obj(c.wakatime);
  if (wk) out.wakatime = { minMinutes: int(wk.minMinutes, 5, 720, 'Minutes a day') ?? 30 };
  const duo = obj(c.duolingo);
  if (duo) out.duolingo = { minXp: int(duo.minXp, 1, 2000, 'XP a day') ?? 10 };
  for (const site of ['chesscom', 'lichess'] as const) {
    const ch = obj(c[site]);
    if (!ch) continue;
    out[site] = strip({
      minGames: int(ch.minGames, 1, 50, 'Games a day') ?? 1,
      ratedOnly: bool(ch.ratedOnly, 'Rated games only'),
      winsOnly: bool(ch.winsOnly, 'Wins only'),
    });
  }
  const po = obj(c.post);
  if (po) {
    const platforms = po.platforms === undefined ? [...POST_PLATFORMS] : po.platforms;
    if (!Array.isArray(platforms) || !platforms.length || !platforms.every((x) => (POST_PLATFORMS as readonly string[]).includes(x as string))) {
      throw bad(`platforms must be some of ${POST_PLATFORMS.join(', ')}`);
    }
    const tag = po.tag;
    if (tag !== undefined && (typeof tag !== 'string' || tag.trim().length < 2 || tag.trim().length > 60)) throw bad('the tag needs 2 to 60 characters');
    out.post = strip({
      platforms: [...new Set(platforms as PostPlatform[])],
      tag: (tag as string | undefined)?.trim() || undefined,
      dayNumber: bool(po.dayNumber, 'Say the day number'),
    });
  }
  const fr = obj(c.friends);
  if (fr) out.friends = { minConfirms: int(fr.minConfirms, 1, 3, 'Confirmations needed') ?? 1 };
  const ci = obj(c.checkin);
  if (ci) {
    const pl = obj(ci.place);
    let place: { name: string; lat: number; lng: number } | undefined;
    if (pl) {
      const { name, lat, lng } = pl;
      if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 80) throw bad('the place needs a name of 2 to 80 characters');
      if (typeof lat !== 'number' || typeof lng !== 'number' || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw bad('the place needs a valid location');
      place = { name: name.trim(), lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
    }
    out.checkin = strip({ place, radiusM: int(ci.radiusM, 50, 1000, 'Distance from the place') ?? 150, minMinutes: int(ci.minMinutes, 0, 240, 'Minutes between check-in and check-out') || undefined });
  }
  const yt = obj(c.youtube);
  if (yt) out.youtube = { minUploads: int(yt.minUploads, 1, 10, 'Uploads a day') ?? 1 };
  const tw = obj(c.twitch);
  if (tw) out.twitch = { minMinutes: int(tw.minMinutes, 10, 720, 'Minutes streamed a day') ?? 60 };
  const st = obj(c.steam);
  if (st) {
    const appId = int(st.appId, 1, 99_999_999, 'Steam game');
    if (!appId) throw bad('choose the Steam game');
    const game = typeof st.game === 'string' ? st.game.trim().slice(0, 80) : undefined;
    out.steam = strip({ appId, game: game || undefined });
  }
  const td = obj(c.todoist);
  if (td) out.todoist = { minTasks: int(td.minTasks, 1, 50, 'Tasks a day') ?? 3 };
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
  const rd = obj(c.reading);
  if (rd) {
    if (typeof rd.bookId !== 'string' || !/^[0-9a-f-]{36}$/i.test(rd.bookId)) throw bad('upload the book people will read');
    const quiz = oneOf(rd.quiz, ['host', 'ai'] as const, 'Quiz questions') ?? 'ai';
    out.reading = {
      bookId: rd.bookId.toLowerCase(),
      // Filled in from the uploaded book by ChallengesService.
      bookTitle: '',
      pageCount: 0,
      plan: readingPlan(rd.plan),
      minMinutes: int(rd.minMinutes, 5, 600, 'Minutes of reading a day') ?? 30,
      quiz,
      questions: quiz === 'host' ? quizSchedule(rd.questions) : undefined,
      questionsPerDay: int(rd.questionsPerDay, 3, 10, 'Questions a day') ?? 5,
      passPercent: int(rd.passPercent, 50, 100, 'Score to pass') ?? 60,
      attempts: int(rd.attempts, 1, 3, 'Tries at the quiz') ?? 2,
    };
    if (!out.reading.questions) delete out.reading.questions;
  }
  if (c.criteria !== undefined) {
    if (!Array.isArray(c.criteria) || c.criteria.length > 10) throw bad('add at most 10 extra rules');
    out.criteria = c.criteria.map((raw, i) => {
      const r = obj(raw) ?? {};
      const text = typeof r.text === 'string' ? r.text.trim() : '';
      if (text.length < 5 || text.length > 200) throw bad(`rule ${i + 1} needs 5 to 200 characters`);
      const check = oneOf(r.check, ['photo', 'self'] as const, `Rule ${i + 1} check`) ?? 'self';
      // A self-reported rule can't be enforced, so it can't decide whether a day counts.
      const required = check === 'photo' && bool(r.required, `Rule ${i + 1} required`) !== false;
      return { id: `r${i + 1}`, text, frequency: oneOf(r.frequency, ['daily', 'weekly', 'total'] as const, `Rule ${i + 1} frequency`) ?? 'daily', check, required };
    });
    if (!out.criteria.length) delete out.criteria;
  }
  return out;
}

/** File extensions per language for the GitHub "only these languages" rule. */
export const GITHUB_LANGUAGES: Record<string, string[]> = {
  rust: ['.rs'],
  typescript: ['.ts', '.tsx'],
  javascript: ['.js', '.jsx', '.mjs', '.cjs'],
  python: ['.py'],
  go: ['.go'],
  solidity: ['.sol'],
  java: ['.java'],
  kotlin: ['.kt', '.kts'],
  swift: ['.swift'],
  'c++': ['.cpp', '.cc', '.hpp', '.h'],
  c: ['.c', '.h'],
  'c#': ['.cs'],
  ruby: ['.rb'],
  php: ['.php'],
  dart: ['.dart'],
  move: ['.move'],
};

/** Problem slugs per day: up to 5 a day, up to 366 days. */
function problemSchedule(v: unknown) {
  if (!Array.isArray(v) || v.length > 366) throw bad('the problem list can cover at most 366 days');
  return v.map((day, i) => {
    if (!Array.isArray(day) || !day.length || day.length > 5) throw bad(`day ${i + 1} needs 1 to 5 problems`);
    return day.map((s) => {
      if (typeof s !== 'string' || !/^[a-z0-9-]{1,100}$/.test(s)) throw bad(`day ${i + 1} has a problem that isn't a LeetCode problem link`);
      return s;
    });
  });
}

/** Pages per day for a reading challenge: [first, last], 1-based. */
function readingPlan(v: unknown): [number, number][] {
  if (!Array.isArray(v) || !v.length || v.length > 366) throw bad('set the pages to read for each day');
  return v.map((day, i) => {
    if (!Array.isArray(day) || day.length !== 2 || !day.every((n) => Number.isInteger(n) && n >= 1 && n <= 20_000) || day[0] > day[1]) {
      throw bad(`day ${i + 1} needs a first and last page`);
    }
    if (day[1] - day[0] >= 200) throw bad(`day ${i + 1} covers more than 200 pages`);
    return [day[0], day[1]] as [number, number];
  });
}

/** Host-written questions: 1 to 10 a day, 2 to 5 options each. */
function quizSchedule(v: unknown): QuizQuestion[][] {
  if (!Array.isArray(v) || !v.length || v.length > 366) throw bad('write the quiz questions for each day, or let AI write them');
  return v.map((day, i) => {
    if (!Array.isArray(day) || !day.length || day.length > 10) throw bad(`day ${i + 1} needs 1 to 10 questions`);
    return day.map((raw, j) => {
      const r = obj(raw) ?? {};
      const what = `day ${i + 1}, question ${j + 1}`;
      const q = typeof r.q === 'string' ? r.q.trim() : '';
      if (q.length < 5 || q.length > 300) throw bad(`${what} needs 5 to 300 characters`);
      const options = Array.isArray(r.options) ? r.options.map((o) => (typeof o === 'string' ? o.trim() : '')) : [];
      if (options.length < 2 || options.length > 5 || options.some((o) => !o || o.length > 200)) throw bad(`${what} needs 2 to 5 answers of up to 200 characters`);
      if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw bad(`${what} has the same answer twice`);
      if (!Number.isInteger(r.answer) || (r.answer as number) < 0 || (r.answer as number) >= options.length) throw bad(`${what} needs a correct answer`);
      return { q, options, answer: r.answer as number };
    });
  });
}

/** The settings people can see: host quiz answers removed. */
export function publicConfig(cfg: VerificationConfig): VerificationConfig {
  if (!cfg.reading?.questions) return cfg;
  const { questions: _hidden, ...reading } = cfg.reading;
  return { ...cfg, reading };
}

function list(v: unknown, max: number, pattern: RegExp, what: string, ok: (v: string) => boolean) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && pattern.test(x.trim()) && ok(x.trim()))) {
    throw bad(`${what}: up to ${max}, from the supported list`);
  }
  const out = [...new Set(v.map((x: string) => x.trim()))];
  return out.length ? out : undefined;
}
