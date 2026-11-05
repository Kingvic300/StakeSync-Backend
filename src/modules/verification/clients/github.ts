import { createHash } from 'node:crypto';
import { fetchJson, ProviderAuthError } from '../../../common/http.js';

/**
 * One repo we can't read doesn't fail the whole check: deleted or made private (404, 409), or
 * blocked by its organization's SSO or OAuth app policy (403 while the token itself is fine).
 */
function skippable(e: unknown) {
  return (e instanceof ProviderAuthError && e.status === 403) || (e instanceof Error && /HTTP (404|409)/.test(e.message));
}

// GitHub's API is free: 5,000 requests an hour per connected user token.
const headers = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'Stake-Sync',
  'X-GitHub-Api-Version': '2022-11-28',
});

export interface QualifyingCommit {
  sha: string;
  repo: string;
  message: string;
  at: Date;
  changed: number;
  /** Most counted lines in a single file: a very large one looks like a paste */
  largest: number;
  /** Fingerprints of the code each file added, to spot the same code under a new commit */
  hashes: string[];
}

export interface QualifyingPr {
  url: string;
  repo: string;
  title: string;
  at: Date;
  merged: boolean;
}

/** Repositories the person contributed commits to in (roughly) this window. */
async function activeRepos(token: string, login: string, from: Date, to: Date) {
  const query = `query($login:String!,$from:DateTime!,$to:DateTime!){
    user(login:$login){ contributionsCollection(from:$from,to:$to){
      commitContributionsByRepository(maxRepositories:25){ repository{ nameWithOwner } contributions(first:1){ totalCount } }
    } } }`;
  // Contribution days follow the person's GitHub timezone, so widen by a day each side, then
  // filter commits by exact timestamps below.
  const res = await fetchJson<{ data?: { user: { contributionsCollection: { commitContributionsByRepository: { repository: { nameWithOwner: string } }[] } } | null } }>(
    'https://api.github.com/graphql',
    {
      method: 'POST',
      headers: { ...headers(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { login, from: new Date(from.getTime() - 86_400_000).toISOString(), to: new Date(to.getTime() + 86_400_000).toISOString() } }),
      provider: 'github',
    },
  );
  return res.data?.user?.contributionsCollection.commitContributionsByRepository.map((r) => r.repository.nameWithOwner) ?? [];
}

/**
 * Commits authored in [from, to) that change at least `minChanged` lines, excluding merges.
 * Empty and formatting-only commit spam doesn't count (PRD §31).
 */
export interface CommitFilter {
  /** File extensions that count, e.g. [".rs"]; empty = all */
  extensions?: string[];
  /** Path prefixes that count, e.g. ["src/"]; empty = all */
  paths?: string[];
  /** Stop once this many qualifying commits are found */
  enough?: number;
  /** Only real code counts: no docs, notes, data, config or generated files, and no whitespace or comment-only edits. */
  codeOnly?: boolean;
  /** Only commits GitHub received during the window count, whatever date the commit claims. */
  pushedInWindow?: boolean;
  /** Each counted commit must add a new code file (one solution file a day, for example). */
  newFile?: boolean;
  /** Code fingerprints this person already used, with the period they were first used in. */
  seen?: Record<string, number>;
  /** The period being checked, so today's own code isn't mistaken for a repeat on a re-check. */
  period?: number;
}

/** Docs, notes, data, config, media and lockfiles: never code, whatever the language rule says. */
const NOT_CODE_EXT = /\.(md|mdx|markdown|txt|text|rst|adoc|org|csv|tsv|json|jsonc|json5|ya?ml|toml|ini|cfg|conf|env|properties|xml|plist|lock|log|svg|png|jpe?g|gif|webp|bmp|ico|pdf|docx?|xlsx?|pptx?|odt|zip|gz|tgz|tar|7z|rar|mp[34]|mov|wav|ogg|ttf|otf|woff2?|eot|map|snap)$/i;
const NOT_CODE_NAME = /(^|\/)(readme|license|licence|copying|changelog|changes|contributing|authors|notice|codeowners|todo|notes)(\.[^/]*)?$|(^|\/)\.(gitignore|gitattributes|gitmodules|editorconfig|prettierrc|eslintrc|npmrc|nvmrc|dockerignore)[^/]*$|(^|\/)(go\.sum|gemfile\.lock|composer\.lock|poetry\.lock)$/i;
/** Installed packages and build output: pasting these in would add thousands of "lines". */
const GENERATED_DIR = /(^|\/)(node_modules|vendor|third_party|dist|build|out|target|bin|obj|\.next|\.nuxt|coverage|__pycache__|\.venv|venv|\.gradle|pods)\//i;

/** Whether a file is source code, for "code only" challenges. */
export function isCodeFile(name: string) {
  return !NOT_CODE_EXT.test(name) && !NOT_CODE_NAME.test(name) && !GENERATED_DIR.test(name) && !/\.min\.(js|css)$/i.test(name);
}

/** Comment-only lines in the common languages. Preprocessor lines (#include, #define…) are code. */
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*(\s|\/|$)|<!--|-->|--\s|#(?!\s*(include|define|import|pragma|if|ifdef|ifndef|endif|else|elif|undef|region|endregion)\b|!|\[))/;

/**
 * Lines that really changed in a diff. Blank lines, comment-only lines and lone brackets don't
 * count, and a line removed and added back with only whitespace changed cancels out, so
 * reformatting, re-indenting or shuffling comments never passes for a day's work.
 */
export function substantiveChanges(patch: string) {
  const added = new Map<string, number>();
  const removed = new Map<string, number>();
  for (const line of patch.split('\n')) {
    const sign = line[0];
    if ((sign !== '+' && sign !== '-') || line.startsWith('+++') || line.startsWith('---')) continue;
    const body = line.slice(1);
    const text = body.replace(/\s+/g, '');
    if (!text || COMMENT_LINE.test(body) || /^[{}()[\];,]+$/.test(text)) continue;
    const side = sign === '+' ? added : removed;
    side.set(text, (side.get(text) ?? 0) + 1);
  }
  let n = 0;
  for (const [t, k] of added) n += Math.max(0, k - (removed.get(t) ?? 0));
  for (const [t, k] of removed) n += Math.max(0, k - (added.get(t) ?? 0));
  return n;
}

type DiffFile = { filename: string; changes: number; patch?: string; status?: string };

/**
 * A fingerprint of the code a diff adds: its real added lines with spacing removed. Small edits
 * (under 3 lines) are too common to fingerprint.
 */
export function addedCodeHash(patch: string) {
  const lines = patch
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1))
    .filter((l) => l.trim() && !COMMENT_LINE.test(l))
    .map((l) => l.replace(/\s+/g, ''));
  return lines.length >= 3 ? createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 20) : null;
}

/** Changed lines in a commit or pull request's files that count under the challenge's rules. */
function countedChanges(files: DiffFile[], filter: CommitFilter) {
  let changed = 0;
  let largest = 0;
  let newFile = false;
  const hashes: string[] = [];
  for (const f of files) {
    if (/(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|.*\.min\.(js|css))$/.test(f.filename) || !fileCounts(f.filename, filter) || (filter.codeOnly && !isCodeFile(f.filename))) continue;
    const hash = f.patch !== undefined ? addedCodeHash(f.patch) : null;
    // Code this person already used on an earlier day (deleted, then added back) doesn't count again.
    if (hash && filter.seen && filter.seen[hash] !== undefined && filter.seen[hash] !== filter.period) continue;
    // GitHub leaves out the diff of very large files; their raw count stands in then.
    const n = filter.codeOnly && f.patch !== undefined ? substantiveChanges(f.patch) : f.changes;
    if (!n) continue;
    changed += n;
    largest = Math.max(largest, n);
    if (f.status === 'added') newFile = true;
    if (hash) hashes.push(hash);
  }
  return { changed, largest, newFile, hashes };
}

/**
 * The commits GitHub actually received during [from, to), from the repository's push activity.
 * Commit dates are whatever the author's clock (or `git commit --date`) says; the push time isn't.
 * Null when the activity can't be read, so the check falls back to commit dates.
 */
async function pushedShas(token: string, repo: string, login: string, from: Date, to: Date): Promise<Set<string> | null> {
  const pushes = await fetchJson<{ before: string; after: string; timestamp: string; actor?: { login: string } | null }[]>(
    `https://api.github.com/repos/${repo}/activity?${new URLSearchParams({ activity_type: 'push', actor: login, per_page: '50' })}`,
    { headers: headers(token), provider: 'github' },
  ).catch(() => null);
  if (!pushes) return null;
  const inWindow = pushes.filter((p) => {
    const t = new Date(p.timestamp).getTime();
    return t >= from.getTime() && t < to.getTime();
  });
  const shas = new Set<string>();
  for (const p of inWindow.slice(0, 10)) {
    shas.add(p.after);
    // A brand-new branch has no "before"; its head commit is what was pushed.
    if (/^0+$/.test(p.before)) continue;
    const cmp = await fetchJson<{ commits: { sha: string }[] }>(`https://api.github.com/repos/${repo}/compare/${p.before}...${p.after}`, { headers: headers(token), provider: 'github' }).catch(() => null);
    for (const c of cmp?.commits ?? []) shas.add(c.sha);
  }
  return shas;
}

/** Whether a changed file counts under the challenge's language and path rules. */
export function fileCounts(name: string, f: CommitFilter) {
  const ext = !f.extensions?.length || f.extensions.some((e) => name.toLowerCase().endsWith(e));
  const path = !f.paths?.length || f.paths.some((p) => (p.endsWith('/') ? name.startsWith(p) : name === p || name.startsWith(`${p}/`)));
  return ext && path;
}

export async function qualifyingCommits(token: string, login: string, from: Date, to: Date, minChanged: number, onlyRepo?: string, filter: CommitFilter = {}): Promise<QualifyingCommit[]> {
  const repos = onlyRepo ? [onlyRepo] : await activeRepos(token, login, from, to);
  const out: QualifyingCommit[] = [];
  for (const repo of repos.slice(0, 15)) {
    const list = await fetchJson<{ sha: string; commit: { message: string; author: { date: string } }; parents: unknown[] }[]>(
      `https://api.github.com/repos/${repo}/commits?${new URLSearchParams({ author: login, since: from.toISOString(), until: to.toISOString(), per_page: '20' })}`,
      { headers: headers(token), provider: 'github' },
    ).catch((e: unknown) => {
      if (skippable(e)) return [];
      throw e;
    });
    const pushed = filter.pushedInWindow ? await pushedShas(token, repo, login, from, to) : null;
    for (const c of list.filter((c) => c.parents.length <= 1 && (!pushed || pushed.has(c.sha))).slice(0, 8)) {
      const detail = await fetchJson<{ stats?: { additions: number; deletions: number }; files?: DiffFile[] }>(
        `https://api.github.com/repos/${repo}/commits/${c.sha}`,
        { headers: headers(token), provider: 'github' },
      ).catch((e: unknown) => {
        if (skippable(e)) return { files: [] };
        throw e;
      });
      // Lockfiles and generated files don't count toward "meaningful" changes.
      const counted = countedChanges(detail.files ?? [], filter);
      if (counted.changed >= minChanged && (!filter.newFile || counted.newFile)) {
        out.push({ sha: c.sha, repo, message: c.commit.message.split('\n')[0].slice(0, 120), at: new Date(c.commit.author.date), changed: counted.changed, largest: counted.largest, hashes: counted.hashes });
      }
    }
    if (out.length >= Math.max(5, filter.enough ?? 0)) break; // enough evidence for one period
  }
  return out;
}

/** Counted changed lines in a pull request, read from its files (up to 100). */
export async function pullRequestChanges(token: string, prUrl: string, filter: CommitFilter) {
  const m = prUrl.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (!m) return 0;
  const files = await fetchJson<DiffFile[]>(`https://api.github.com/repos/${m[1]}/pulls/${m[2]}/files?per_page=100`, { headers: headers(token), provider: 'github' }).catch((e: unknown) => {
    if (skippable(e)) return [];
    throw e;
  });
  return countedChanges(files, filter).changed;
}

/** The repository's owner and whether it's a fork, to check a member's own repo when they join. */
export async function repoInfo(token: string, repo: string) {
  return fetchJson<{ full_name: string; owner: { login: string }; fork: boolean; private: boolean }>(`https://api.github.com/repos/${repo}`, { headers: headers(token), provider: 'github' });
}

export async function pullRequests(token: string, login: string, from: Date, to: Date, mergedOnly: boolean, onlyRepo?: string): Promise<QualifyingPr[]> {
  const range = `${from.toISOString().slice(0, 19)}Z..${to.toISOString().slice(0, 19)}Z`;
  const q = [`author:${login}`, 'type:pr', mergedOnly ? `merged:${range}` : `created:${range}`, onlyRepo ? `repo:${onlyRepo}` : ''].filter(Boolean).join(' ');
  const res = await fetchJson<{ items: { html_url: string; title: string; created_at: string; repository_url: string; pull_request?: { merged_at: string | null } }[] }>(
    `https://api.github.com/search/issues?${new URLSearchParams({ q, per_page: '30' })}`,
    { headers: headers(token), provider: 'github' },
  );
  return res.items.map((i) => ({
    url: i.html_url,
    repo: i.repository_url.split('/repos/')[1],
    title: i.title.slice(0, 120),
    at: new Date(i.pull_request?.merged_at ?? i.created_at),
    merged: Boolean(i.pull_request?.merged_at),
  }));
}
