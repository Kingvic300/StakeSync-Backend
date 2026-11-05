import { Injectable } from '@nestjs/common';
import { GITHUB_LANGUAGES } from '../../challenges/verification-config.js';
import { pullRequestChanges, pullRequests, qualifyingCommits, type QualifyingPr } from '../clients/github.js';
import { plural, type AdapterContext, type CountResult, type DayResult, type VerificationAdapter } from './adapter.js';

/** The repository that counts: the shared one, the member's own, any (undefined), or null when they haven't picked theirs. */
function repoFor(ctx: AdapterContext): string | undefined | null {
  const cfg = ctx.challenge.verificationConfig.github ?? {};
  if (cfg.ownRepo) return ctx.participant.repo ?? null;
  return cfg.repo;
}

/** Pull requests that pass the same code rules as commits. Without code rules every one counts. */
async function codePrs(ctx: AdapterContext, prs: QualifyingPr[], filter: { extensions?: string[]; paths?: string[]; codeOnly?: boolean }, minChanged: number) {
  if (!filter.codeOnly && !filter.extensions?.length && !filter.paths?.length) return prs;
  const out: QualifyingPr[] = [];
  // Each one costs a request, so look at the newest few.
  for (const pr of prs.slice(0, 10)) if ((await pullRequestChanges(ctx.token!, pr.url, filter)) >= minChanged) out.push(pr);
  return out;
}

/** Commits with real changes and pull requests (PRD §9). Formatting-only and empty commits don't count. */
@Injectable()
export class GithubAdapter implements VerificationAdapter {
  readonly key = 'github' as const;

  async day(ctx: AdapterContext): Promise<DayResult> {
    const cfg = ctx.challenge.verificationConfig.github ?? {};
    const need = cfg.minCommits ?? 1;
    const extensions = (cfg.languages ?? []).flatMap((l) => GITHUB_LANGUAGES[l.toLowerCase()] ?? []);
    const repo = repoFor(ctx);
    if (repo === null) return { outcome: 'failed', detail: 'No repository chosen for this challenge yet' };
    const period = Math.floor(ctx.from.getTime() / 1000);
    const seen = ((ctx.participant.baseline as { ghSeen?: Record<string, number> }).ghSeen ?? {}) as Record<string, number>;
    const filter = { extensions, paths: cfg.paths, enough: need, codeOnly: cfg.codeOnly, pushedInWindow: cfg.pushedInWindow, newFile: cfg.newFile, seen, period };
    const commits = await qualifyingCommits(ctx.token!, ctx.account!, ctx.from, ctx.to, cfg.minChangedLines ?? 5, repo, filter);
    const scope = [cfg.languages?.length ? `in ${cfg.languages.join(' or ')}` : '', cfg.paths?.length ? `under ${cfg.paths.join(', ')}` : ''].filter(Boolean).join(' ');
    if (commits.length >= need) {
      const repos = [...new Set(commits.map((c) => c.repo))];
      const hashes = [...new Set(commits.flatMap((c) => c.hashes))];
      const largest = Math.max(...commits.map((c) => c.largest));
      // Remember today's code, so adding it back on a later day doesn't count twice. Newest 3,000 kept.
      const ghSeen = Object.fromEntries([...Object.entries(seen), ...hashes.filter((h) => seen[h] === undefined).map((h) => [h, period] as const)].slice(-3000));
      return {
        outcome: 'verified',
        review: cfg.reviewOver && largest > cfg.reviewOver ? `One file gained ${largest} lines of code in a single commit, which can be a paste` : undefined,
        baselinePatch: { ghSeen },
        detail: `${plural(commits.length, 'commit')} to ${repos.slice(0, 2).join(', ')}${repos.length > 2 ? ` and ${repos.length - 2} more` : ''}`,
        evidence: { commits: commits.map((c) => ({ sha: c.sha, repo: c.repo, message: c.message, at: c.at, changed: c.changed, largest: c.largest })), pushChecked: Boolean(cfg.pushedInWindow) },
        // Commit SHAs and code fingerprints: the same work on two accounts is flagged.
        fingerprints: [...commits.map((c) => `gh:${c.sha}`), ...hashes.map((h) => `ghc:${h}`)],
        units: commits.length,
      };
    }
    // A pull request can stand in for a single commit (not for a multi-commit rule), checked against the same file rules.
    // A pull request can't show a new file was added that day, so that rule needs real commits.
    if (cfg.countPullRequests !== false && need === 1 && !cfg.newFile) {
      const prs = await codePrs(ctx, await pullRequests(ctx.token!, ctx.account!, ctx.from, ctx.to, Boolean(cfg.mergedOnly), repo), filter, cfg.minChangedLines ?? 5);
      if (prs.length) {
        return {
          outcome: 'verified',
          detail: `${plural(prs.length, 'pull request')} in ${prs[0].repo}`,
          evidence: { pullRequests: prs },
          fingerprints: prs.map((p) => `ghpr:${p.url}`),
          units: prs.length,
        };
      }
    }
    return {
      outcome: 'failed',
      detail: `${commits.length} of ${plural(need, 'qualifying commit')}${scope ? ` ${scope}` : ''}${repo ? ` to ${repo}` : ''} (each needs ${cfg.minChangedLines ?? 5}+ changed ${cfg.codeOnly ? 'lines of code' : 'lines'})`,
      evidence: { checkedFrom: ctx.from, checkedTo: ctx.to, found: commits.length },
    };
  }

  async count(ctx: AdapterContext): Promise<CountResult> {
    const cfg = ctx.challenge.verificationConfig.github ?? {};
    const repo = repoFor(ctx);
    if (repo === null) return { total: 0, detail: 'No repository chosen for this challenge yet' };
    const extensions = (cfg.languages ?? []).flatMap((l) => GITHUB_LANGUAGES[l.toLowerCase()] ?? []);
    const prs = await codePrs(ctx, await pullRequests(ctx.token!, ctx.account!, ctx.from, ctx.to, cfg.mergedOnly !== false, repo), { extensions, paths: cfg.paths, codeOnly: cfg.codeOnly }, cfg.minChangedLines ?? 5);
    return {
      total: prs.length,
      detail: `${plural(prs.length, cfg.mergedOnly !== false ? 'merged pull request' : 'pull request')}`,
      evidence: { pullRequests: prs.slice(0, 50) },
      fingerprints: prs.map((p) => `ghpr:${p.url}`),
    };
  }
}
