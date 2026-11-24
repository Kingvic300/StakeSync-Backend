import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Setting } from '../modules/payments/entities/payment.entities.js';

export interface PenaltyStructure {
  key: string;
  name: string;
  freeStrikes: number;
  /** Percent of stake added per miss after free strikes; last step repeats. */
  penalties: [number, number, number];
  note: string;
}

/** Approved penalty structures (PRD §8, §19). Creators pick one; they can't write their own. */
export const DEFAULT_STRUCTURES: PenaltyStructure[] = [
  { key: 'gentle', name: 'Gentle', freeStrikes: 3, penalties: [5, 10, 15], note: 'Best for first-timers and long challenges' },
  { key: 'standard', name: 'Standard', freeStrikes: 2, penalties: [10, 15, 20], note: 'A balance of forgiveness and pressure' },
  { key: 'strict', name: 'Strict', freeStrikes: 1, penalties: [15, 25, 35], note: 'For short, high-commitment sprints' },
];

export interface PlatformFees {
  /** Platform's share of forfeited stakes and penalties; finishers split the rest. */
  forfeitBps: number;
  /** On top of each stake when joining. */
  joinBps: number;
  /** On top of what an organization puts in a challenge's pool. Refunded if the challenge is cancelled. */
  orgSponsorBps?: number;
  /** Credit group challenges: share of a leaver's stake the platform keeps before forfeits are split, when they leave after the start. */
  leaveBps: number;
  /** Credit challenges: share of the stake charged from the balance when a freeze is used. */
  freezeBps: number;
}

/**
 * What one credit is worth in naira when it's withdrawn. Set by a Super admin; until it's set,
 * naira withdrawals stay closed. Deposits use their own price (CREDIT_PRICE), and the gap between
 * the two covers conversion when someone takes out a different currency than they put in.
 * USDC is always 10 credits = 1 USDC.
 */
export interface CreditRates {
  ngnPerCreditSell: number | null;
  /** Naira per credit when buying by bank transfer. Null: CREDIT_PRICE (if Paystack charges NGN). */
  ngnPerCreditBuy?: number | null;
}

export interface WithdrawalLimits {
  minUsd: number;
  /** Per person, across all their requests in the last 24 hours. */
  dailyMaxUsd: number;
  /** At or above this, a second admin has to approve too. */
  dualApprovalUsd: number;
  /** New payout details wait this long before money can go to them. */
  cooldownHours: number;
  /** Withdrawal fee in bps of the credits withdrawn (150 = 1.5%), taken from the amount. */
  feeBps: number;
  /** The smallest withdrawal fee, in credits (dollars). */
  feeMinUsd: number;
}

const DEFAULTS: Record<string, unknown> = {
  penalty_structures: DEFAULT_STRUCTURES,
  /** Platform fees in bps (100 = 1%). Must match the on-chain Config; fixed per challenge at creation. */
  fees: { forfeitBps: 6000, joinBps: 200, orgSponsorBps: 500, leaveBps: 500, freezeBps: 100 } satisfies PlatformFees,
  banner: null,
  limits: { maxStakeUsd: 500, maxSponsorUsd: 100_000, maxParticipants: 10_000, maxDurationDays: 128 },
  rates: { ngnPerCreditSell: null, ngnPerCreditBuy: null } satisfies CreditRates,
  withdrawal_limits: { minUsd: 5, dailyMaxUsd: 500, dualApprovalUsd: 200, cooldownHours: 24, feeBps: 150, feeMinUsd: 0.5 } satisfies WithdrawalLimits,
};

@Injectable()
export class SettingsService {
  private cache = new Map<string, { value: unknown; at: number }>();

  constructor(@InjectRepository(Setting) private readonly repo: Repository<Setting>) {}

  async get<T>(key: string): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 30_000) return hit.value as T;
    const row = await this.repo.findOneBy({ key });
    const value = row ? row.value : DEFAULTS[key];
    this.cache.set(key, { value, at: Date.now() });
    return value as T;
  }

  async set(key: string, value: unknown, byId: string | null = null) {
    await this.repo.save({ key, value, updatedById: byId });
    this.cache.set(key, { value, at: Date.now() });
  }

  /** Saved fees over the defaults, so fees added later (leave, freeze) apply before an admin saves them. */
  async fees() {
    return { ...(DEFAULTS.fees as PlatformFees), ...(await this.get<Partial<PlatformFees>>('fees')) };
  }

  structures() {
    return this.get<PenaltyStructure[]>('penalty_structures');
  }

  rates() {
    return this.get<CreditRates>('rates');
  }

  /** Saved limits over the defaults, so fields added later (the fee) apply before an admin saves them. */
  async withdrawalLimits() {
    return { ...(DEFAULTS.withdrawal_limits as WithdrawalLimits), ...(await this.get<Partial<WithdrawalLimits>>('withdrawal_limits')) };
  }

  limits() {
    return this.get<{ maxStakeUsd: number; maxSponsorUsd: number; maxParticipants: number; maxDurationDays: number }>('limits');
  }
}
