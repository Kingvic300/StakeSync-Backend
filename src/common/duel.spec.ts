import { describe, expect, it } from 'vitest';
import { duelOutcome } from './settlement-math.js';

const side = (score: number, stake: bigint, left = false) => ({ score, stake, left });

describe('duelOutcome', () => {
  it('returns each stake less 30% when both lost, whatever the scores', () => {
    const lost = (score: number, stake: bigint) => ({ ...side(score, stake), lost: true });
    // 100 each: each gets 70 back, the platform keeps 30 from each.
    expect(duelOutcome(lost(20, 100n), lost(3, 100n))).toEqual({ winner: null, payouts: [70n, 70n], fee: 60n });
    expect(duelOutcome(lost(5, 100n), lost(9, 100n))).toEqual({ winner: null, payouts: [70n, 70n], fee: 60n });
  });
  it('pays the more consistent person both stakes, less 20% of what they won', () => {
    // Both stake 50: winner gets 50 back + 50 won − 10 fee = 90.
    expect(duelOutcome(side(20, 50n), side(17, 50n))).toEqual({ winner: 0, payouts: [90n, 0n], fee: 10n });
    expect(duelOutcome(side(3, 50n), side(9, 50n))).toEqual({ winner: 1, payouts: [0n, 90n], fee: 10n });
  });
  it('returns both stakes on a draw, with no fee', () => {
    expect(duelOutcome(side(12, 50n), side(12, 30n))).toEqual({ winner: null, payouts: [50n, 30n], fee: 0n });
  });
  it('caps winnings at the winner’s own stake and returns the rest', () => {
    // Winner staked 20, loser 100: winner can win 20 (fee 4); loser gets 80 back.
    expect(duelOutcome(side(10, 20n), side(5, 100n))).toEqual({ winner: 0, payouts: [36n, 80n], fee: 4n });
  });
  it('makes leaving early a loss, however the days went', () => {
    expect(duelOutcome(side(25, 50n, true), side(1, 50n))).toEqual({ winner: 1, payouts: [0n, 90n], fee: 10n });
  });
  it('pays nobody when both left', () => {
    expect(duelOutcome(side(5, 50n, true), side(5, 50n, true))).toEqual({ winner: null, payouts: [0n, 0n], fee: 100n });
  });
});
