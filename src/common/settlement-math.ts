// TypeScript port of the program's math.rs. Same integer rules, so previews and off-chain
// (no-money) challenges settle exactly as the program would (PRD §30).

const BPS = 10_000n;

/**
 * First `freeStrikes` misses cost nothing; each further miss adds the next ladder step (last
 * repeats). `ladderPercent` is in percent, e.g. [5, 10, 15].
 */
export function penalty(stake: bigint, missed: number, freeStrikes: number, ladderPercent: number[]): bigint {
  const penalized = Math.max(0, missed - freeStrikes);
  const steps = ladderBps(ladderPercent);
  let bps = 0n;
  for (let i = 0; i < penalized; i++) {
    bps += BigInt(steps[Math.min(i, 2)]);
    if (bps >= BPS) return stake;
  }
  return (stake * bps) / BPS;
}

/** Only proven misses count. */
export const completed = (missed: number, periodCount: number, required: number) => missed <= Math.max(0, periodCount - required);

export const forfeit = (stake: bigint, done: boolean, pen: bigint) => (done ? (pen < stake ? pen : stake) : stake);

/** Joining fee, paid on top of the stake. */
export const joinFee = (stake: bigint, joinFeeBps: number) => (stake * BigInt(joinFeeBps)) / BPS;

/**
 * The platform keeps `feeBps` of forfeited stakes and penalties (60% by default); finishers split
 * the rest plus all sponsor money equally. A finisher's own stake, less penalties, is never charged.
 */
export function distribute(sponsorPool: bigint, forfeited: bigint, finishers: number, feeBps: number, toFinishers: boolean) {
  const fee = (forfeited * BigInt(feeBps)) / BPS;
  const net = forfeited - fee;
  if (finishers === 0) return { rewardPerFinisher: 0n, treasury: forfeited, sponsorsReclaim: true };
  const pool = sponsorPool + (toFinishers ? net : 0n);
  const reward = pool / BigInt(finishers);
  const dust = pool - reward * BigInt(finishers);
  return { rewardPerFinisher: reward, treasury: fee + (toFinishers ? 0n : net) + dust, sponsorsReclaim: false };
}

/** Pads the approved ladder (percent) to the program's three basis-point steps. */
export function ladderBps(percent: number[]): [number, number, number] {
  const bps = percent.map((p) => Math.round(p * 100));
  const a = bps[0] ?? 0;
  const b = bps[1] ?? a;
  return [a, b, bps[2] ?? b];
}

/** Stake-Sync's cut of what a 1-on-1 winner wins (not of their own stake): 20%. */
export const DUEL_FEE_BPS = 2000;
/** When both people lose a duel, each gets back their stake less this share. */
export const DUEL_BOTH_LOST_FEE_BPS = 3000;

/** A 1-on-1 is two people in a private challenge capped at two. */
export const isDuel = (c: { participantLimit: number | null; privacy: string }) => c.participantLimit === 2 && c.privacy === 'private';

export interface DuelSide {
  /** Verified days (days mode) or progress (count mode) */
  score: number;
  stake: bigint;
  /** Left early, which forfeits however the days went */
  left: boolean;
  /** Didn't finish the challenge (missed too many days, or short of the target) */
  lost?: boolean;
}

/**
 * 1-on-1 settlement: the more consistent person takes the other's stake, less a 20% fee on what
 * they won. Different stakes are matched: you can only win as much as you put in, and the rest
 * goes back. A draw returns both stakes with no fee. Leaving early loses; if both left, nobody is paid.
 */
export function duelOutcome(a: DuelSide, b: DuelSide): { winner: 0 | 1 | null; payouts: [bigint, bigint]; fee: bigint } {
  // Both lost: each gets their stake back less the 30% fee, whatever the scores were.
  if (a.lost && b.lost) {
    const feeA = (a.stake * BigInt(DUEL_BOTH_LOST_FEE_BPS)) / BPS;
    const feeB = (b.stake * BigInt(DUEL_BOTH_LOST_FEE_BPS)) / BPS;
    return { winner: null, payouts: [a.stake - feeA, b.stake - feeB], fee: feeA + feeB };
  }
  if (a.left && b.left) return { winner: null, payouts: [0n, 0n], fee: (a.stake + b.stake) };
  const winner: 0 | 1 | null = a.left ? 1 : b.left ? 0 : a.score === b.score ? null : a.score > b.score ? 0 : 1;
  if (winner === null) return { winner, payouts: [a.stake, b.stake], fee: 0n };
  const [w, l] = winner === 0 ? [a, b] : [b, a];
  const won = l.stake < w.stake ? l.stake : w.stake;
  const fee = (won * BigInt(DUEL_FEE_BPS)) / BPS;
  const payW = w.stake + won - fee;
  const payL = l.stake - won;
  return { winner, payouts: winner === 0 ? [payW, payL] : [payL, payW], fee };
}

/**
 * The early-leave fee: the challenge's leaveFeeBps of the stake, when a member of a credit group
 * challenge leaves after it started. Kept by the platform out of the forfeited stake before forfeits
 * are split. Nothing before the start, in a 1-on-1, or in a challenge created without the fee.
 */
export function leaveFeeFor(c: { leaveFeeBps: number; currency: string; startsAt: Date; participantLimit: number | null; privacy: string }, stake: bigint, at: Date) {
  if (!c.leaveFeeBps || c.currency !== 'credits' || isDuel(c) || at < c.startsAt || stake <= 0n) return 0n;
  return (stake * BigInt(c.leaveFeeBps)) / BPS;
}

/** The freeze fee: the challenge's freezeFeeBps of the stake, charged from the balance (credit challenges). */
export function freezeFeeFor(c: { freezeFeeBps: number; currency: string }, stake: bigint) {
  if (!c.freezeFeeBps || c.currency !== 'credits' || stake <= 0n) return 0n;
  return (stake * BigInt(c.freezeFeeBps)) / BPS;
}
