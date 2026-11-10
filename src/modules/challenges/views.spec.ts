import { describe, expect, it } from 'vitest';
import { stakeLost } from './views.js';

const c = { freeStrikes: 0, penaltiesBps: [500, 1000, 1500] };
const p = { stake: 10_000_000n, leftAt: null, settled: false, completed: null, claimable: 0n, missedCount: 1 };

describe('stakeLost', () => {
  it('counts only penalties while the challenge runs', () => {
    expect(stakeLost(c, p)).toBe(500_000n);
  });

  it('counts the whole stake once settled without finishing', () => {
    // The "Read 10 pages a day" case: one missed day, not completed, nothing paid back.
    expect(stakeLost(c, { ...p, settled: true, completed: false })).toBe(10_000_000n);
  });

  it('counts what a 1-on-1 loser did not get back', () => {
    expect(stakeLost(c, { ...p, settled: true, completed: false, claimable: 4_000_000n })).toBe(6_000_000n);
  });

  it('counts the whole stake after leaving early', () => {
    expect(stakeLost(c, { ...p, missedCount: 0, leftAt: new Date() })).toBe(10_000_000n);
  });

  it('counts penalties for a finisher', () => {
    expect(stakeLost(c, { ...p, settled: true, completed: true, claimable: 9_500_000n })).toBe(500_000n);
  });
});
