import { describe, expect, it } from 'vitest';
import { standingCompare, type Standing } from './standings.js';

const s = (id: string, verifiedCount: number, missedCount: number, activatedAt: string): Standing => ({
  id,
  verifiedCount,
  progress: 0,
  missedCount,
  activatedAt: new Date(activatedAt),
});

describe('standingCompare (days)', () => {
  it('ranks more verified days first', () => {
    const cmp = standingCompare('days', new Map());
    const rows = [s('a', 2, 0, '2026-01-01'), s('b', 5, 0, '2026-01-09')].sort(cmp);
    expect(rows.map((r) => r.id)).toEqual(['b', 'a']);
  });

  it('breaks ties by who got their latest day in first, not who joined first', () => {
    const reached = new Map([
      ['late', Date.parse('2026-02-03T18:00:00Z')],
      ['early', Date.parse('2026-02-03T09:00:00Z')],
    ]);
    const rows = [s('late', 4, 0, '2026-01-01'), s('early', 4, 0, '2026-01-20')].sort(standingCompare('days', reached));
    expect(rows.map((r) => r.id)).toEqual(['early', 'late']);
  });

  it('puts fewer misses ahead of submission time', () => {
    const reached = new Map([
      ['clean', Date.parse('2026-02-03T18:00:00Z')],
      ['missed', Date.parse('2026-02-03T09:00:00Z')],
    ]);
    const rows = [s('missed', 4, 1, '2026-01-01'), s('clean', 4, 0, '2026-01-20')].sort(standingCompare('days', reached));
    expect(rows.map((r) => r.id)).toEqual(['clean', 'missed']);
  });

  it('falls back to join order when no submission time is known', () => {
    const rows = [s('new', 0, 0, '2026-03-01'), s('old', 0, 0, '2026-01-01')].sort(standingCompare('days', new Map()));
    expect(rows.map((r) => r.id)).toEqual(['old', 'new']);
  });
});
