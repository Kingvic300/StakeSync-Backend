import { describe, expect, it } from 'vitest';
import { knowledge, knowledgeFor, type KnowledgeFacts } from './knowledge.js';

const f: KnowledgeFacts = { joinPct: 2, forfeitPct: 60, orgSponsorPct: 5, leavePct: 5, freezePct: 1, maxStakeUsd: 500, maxSponsorUsd: 100_000, maxDurationDays: 128, welcomeCredits: 100, realMoney: false, cardTopUp: 'NGN', appUrl: 'https://usestakesync.xyz' };

describe('Assistant knowledge per question', () => {
  it('always sends money, what Stake-Sync is, every page and fees', () => {
    const k = knowledgeFor(f, 'hello');
    for (const s of ['# Money:', '# Stake-Sync: what it is', '# Every page', '# Fees']) expect(k).toContain(s);
  });

  it('adds the sections the question is about, and leaves the rest out', () => {
    const k = knowledgeFor(f, 'How do I connect my GitHub?');
    expect(k).toContain('# Connecting accounts');
    expect(k).toContain('# How verification works');
    expect(k).not.toContain('# Organizations\n');
    expect(k).toContain('not loaded for this question');
  });

  it('uses the page when the question is vague', () => {
    expect(knowledgeFor(f, 'what do I fill in here?', '/create')).toContain('# Creating a challenge');
  });

  it('covers Goal Pacts when asked, or on their pages', () => {
    expect(knowledgeFor(f, 'my accountability partner left')).toContain('# Goal Pacts');
    expect(knowledgeFor(f, 'what is this?', '/pacts/new')).toContain('# Goal Pacts');
  });

  it('is much smaller than the whole knowledge', () => {
    const full = knowledge(f).length;
    expect(knowledgeFor(f, 'How do I withdraw?').length).toBeLessThan(full * 0.6);
  });
});
