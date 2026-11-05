import { describe, expect, it } from 'vitest';
import { withoutBursts } from './adapters/apps.adapters.js';
import { pgnMoves } from './clients/chess.js';

describe('pgnMoves', () => {
  it('counts full moves, not continuation numbers or headers', () => {
    expect(pgnMoves('[Event "Live"]\n[White "ada"]\n\n1. e4 e5 2. Nf3 {a comment} Nc6 3. Bb5 a6 1-0')).toBe(3);
    expect(pgnMoves('1. e4 1... e5 2. Qh5')).toBe(2);
    expect(pgnMoves(undefined)).toBe(0);
  });
});

describe('withoutBursts', () => {
  const at = (s: number) => ({ at: new Date(Date.UTC(2026, 10, 3, 12, 0, s)) });
  it('drops three or more unlocks inside a minute, keeps spread-out ones', () => {
    const spread = [at(0), { at: new Date(Date.UTC(2026, 10, 3, 13)) }];
    const burst = [at(0), at(5), at(9), at(20)];
    expect(withoutBursts(spread)).toHaveLength(2);
    expect(withoutBursts(burst)).toHaveLength(0);
    expect(withoutBursts([at(0), at(30)])).toHaveLength(2);
  });
});
