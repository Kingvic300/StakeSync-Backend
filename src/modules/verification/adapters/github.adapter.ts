import { Injectable } from '@nestjs/common';
import { pullRequests, qualifyingCommits } from '../clients/github.js';
import { plural, type AdapterContext, type CountResult, type DayResult, type VerificationAdapter } from './adapter.js';

/** Commits with real changes and pull requests (PRD §9). Formatting-only and empty commits don't count. */
@Injectable()
export class GithubAdapter implements VerificationAdapter {
  readonly key = 'github' as const;

  async day(ctx: AdapterContext): Promise<DayResult> {
    const cfg = ctx.challenge.verificationConfig.github ?? {};
    const commits = await qualifyingCommits(ctx.token!, ctx.account!, ctx.from, ctx.to, cfg.minChangedLines ?? 5, cfg.repo);
    if (commits.length) {
      const repos = [...new Set(commits.map((c) => c.repo))];
      return {
        outcome: 'verified',
        detail: `${plural(commits.length, 'commit')} to ${repos.slice(0, 2).join(', ')}${repos.length > 2 ? ` and ${repos.length - 2} more` : ''}`,
        evidence: { commits: commits.map((c) => ({ sha: c.sha, repo: c.repo, message: c.message, at: c.at, changed: c.changed })) },
        fingerprints: commits.map((c) => `gh:${c.sha}`),
        units: commits.length,
      };
    }
    if (cfg.countPullRequests !== false) {
      const prs = await pullRequests(ctx.token!, ctx.account!, ctx.from, ctx.to, Boolean(cfg.mergedOnly), cfg.repo);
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
    return { outcome: 'failed', detail: `No qualifying commits or pull requests (commits need ${cfg.minChangedLines ?? 5}+ changed lines)`, evidence: { checkedFrom: ctx.from, checkedTo: ctx.to } };
  }

  async count(ctx: AdapterContext): Promise<CountResult> {
    const cfg = ctx.challenge.verificationConfig.github ?? {};
    const prs = await pullRequests(ctx.token!, ctx.account!, ctx.from, ctx.to, cfg.mergedOnly !== false, cfg.repo);
    return {
      total: prs.length,
      detail: `${plural(prs.length, cfg.mergedOnly !== false ? 'merged pull request' : 'pull request')}`,
      evidence: { pullRequests: prs.slice(0, 50) },
      fingerprints: prs.map((p) => `ghpr:${p.url}`),
    };
  }
}
