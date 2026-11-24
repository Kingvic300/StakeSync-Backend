import { HttpStatus, Injectable } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, type EntityManager, In, LessThan, MoreThan, Repository } from 'typeorm';
import { AppError } from '../../common/errors.js';
import { Events, type CreditsLowEvent, type UserEvent } from '../../common/events.js';
import { toUnits, toUsd } from '../../common/money.js';
import { CreditEntry, type CreditBucket, type CreditKind } from '../payments/entities/payment.entities.js';

/** Every new account starts with this much, in dollars, to stake on credit challenges. */
export const WELCOME_CREDITS = 100;

/** Below this many credits (in dollars), people get a heads-up that they're running low. */
export const LOW_CREDITS = 10;

export const CREDIT_LABEL: Record<CreditKind, string> = {
  welcome: 'Welcome credits',
  purchase: 'Credits bought',
  staked: 'Credits staked',
  join_fee: 'Joining fee',
  sponsored: 'Sponsor pool',
  sponsor_fee: 'Organization sponsor fee',
  payout: 'Credits returned',
  refund: 'Credits refunded',
  grant: 'Credits granted',
  cashout: 'Withdrawal',
  cashout_back: 'Withdrawal returned',
  chargeback: 'Payment reversed',
  freeze_fee: 'Freeze fee',
};

/**
 * Bought credits wait before they can be withdrawn, in case the payment is pulled back: card
 * payments can be charged back for weeks, bank transfers recalled for days. Crypto can't be reversed,
 * so it has no hold. Held credits can still be staked; only withdrawing waits.
 */
export const CARD_HOLD_DAYS = 14;
export const BANK_HOLD_DAYS = 7;
/** Accounts younger than this can only withdraw bought credits this many hours after buying them. */
export const NEW_ACCOUNT_DAYS = 10;
export const NEW_ACCOUNT_HOLD_HOURS = 5;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** Days a purchase's credits are held, from its credit entry's ref. */
export function holdDays(ref: string) {
  if (ref.startsWith('paystack:')) return CARD_HOLD_DAYS;
  // Bank transfers: on the Paystack checkout page, or into a member's own account number.
  if (ref.startsWith('paystack-transfer:') || ref.startsWith('deposit:paystack:') || ref.startsWith('deposit:rubies:')) return BANK_HOLD_DAYS;
  return 0;
}

/** How long a purchase is held: its card or bank hold, and for accounts under NEW_ACCOUNT_DAYS old, at least a short hold. */
export function holdMs(ref: string, accountAgeMs: number) {
  const base = holdDays(ref) * DAY_MS;
  return accountAgeMs < NEW_ACCOUNT_DAYS * DAY_MS ? Math.max(base, NEW_ACCOUNT_HOLD_HOURS * HOUR_MS) : base;
}

/**
 * How much of `rows` (purchase entries) is still on hold at `now`, and when the last of it frees up.
 * A purchase already taken back (`reversed` holds its ref) isn't held twice.
 */
export function heldCredits(rows: { ref: string; amount: bigint; createdAt: Date }[], reversed: Set<string>, now = Date.now(), accountAgeMs = Infinity) {
  let held = 0n;
  let until: Date | null = null;
  for (const r of rows) {
    if (r.amount <= 0n || reversed.has(r.ref)) continue;
    const release = r.createdAt.getTime() + holdMs(r.ref, accountAgeMs);
    if (release <= now) continue;
    held += r.amount;
    if (!until || release > until.getTime()) until = new Date(release);
  }
  return { held, until };
}

/**
 * Credits, in two buckets that never mix (see CreditBucket). Welcome credits are play money: they
 * can't be withdrawn, and anything won with them stays welcome credits. Bought credits, and
 * anything won with them, can be withdrawn. A credit challenge takes one bucket only.
 * Credit challenges follow the same fee model as USDC ones: a joining fee on top of the stake,
 * and the platform share of forfeits is removed at settlement.
 */
/** "12.50 credits" for messages. */
const credits = (units: bigint) => `${toUsd(units).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${units === 1_000_000n ? 'credit' : 'credits'}`;

@Injectable()
export class CreditsService {
  constructor(
    @InjectRepository(CreditEntry) private readonly entries: Repository<CreditEntry>,
    private readonly data: DataSource,
    private readonly events: EventEmitter2,
  ) {}

  @OnEvent(Events.UserSignedUp, { async: true, promisify: true })
  async welcome(e: UserEvent) {
    await this.add(e.userId, 'welcome', toUnits(WELCOME_CREDITS), `welcome:${e.userId}`);
  }

  /** Total credits, or one bucket's. */
  async balance(userId: string, manager: EntityManager = this.entries.manager, bucket?: CreditBucket) {
    const qb = manager.createQueryBuilder(CreditEntry, 'e').select('COALESCE(SUM(e.amount), 0)', 'sum').where('e.user_id = :userId', { userId });
    if (bucket) qb.andWhere('e.bucket = :bucket', { bucket });
    const r = await qb.getRawOne<{ sum: string }>();
    return BigInt(r?.sum ?? '0');
  }

  /** Both buckets at once. */
  async balances(userId: string) {
    const rows = await this.entries
      .createQueryBuilder('e')
      .select('e.bucket', 'bucket')
      .addSelect('COALESCE(SUM(e.amount), 0)', 'sum')
      .where('e.user_id = :userId', { userId })
      .groupBy('e.bucket')
      .getRawMany<{ bucket: CreditBucket; sum: string }>();
    const of = (b: CreditBucket) => BigInt(rows.find((r) => r.bucket === b)?.sum ?? '0');
    return { bought: of('bought'), welcome: of('welcome') };
  }

  /**
   * Idempotent: a ref that's already recorded is left alone. Pass `manager` to write inside a
   * caller's transaction, so the entry commits or rolls back with the rest of the settlement.
   */
  async add(
    userId: string,
    kind: CreditKind,
    amount: bigint,
    ref: string,
    challengeId: string | null = null,
    manager: EntityManager = this.entries.manager,
    bucket: CreditBucket = 'welcome',
  ) {
    await manager.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind, amount, ref, bucket }).orIgnore().execute();
  }

  /**
   * Takes a stake plus its joining fee from the balance, as two entries in one transaction.
   * Spends are serialised per person, so two joins at once can't use the same credits; repeating
   * a ref takes nothing more. `feeRef` must be unique per join, like `ref`. Only the challenge's
   * bucket counts: welcome credits can't pay into a bought-credit challenge, or the other way round.
   */
  async stake(userId: string, amount: bigint, ref: string, challengeId: string, fee = 0n, feeRef = `fee:${ref}`, bucket: CreditBucket = 'welcome') {
    const low = toUnits(LOW_CREDITS);
    const left = await this.data.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`credits:${userId}`]);
      const done = await m.findOneBy(CreditEntry, { ref });
      if (done) return;
      const balance = await this.balance(userId, m, bucket);
      if (balance < amount + fee) {
        const feeNote = fee > 0n ? ` You need $${toUsd(amount + fee).toFixed(2)}: the $${toUsd(amount).toFixed(2)} stake plus the $${toUsd(fee).toFixed(2)} joining fee.` : '';
        const which = bucket === 'bought' ? 'bought credits (welcome credits can’t be used here)' : 'welcome credits (bought credits can’t be used here)';
        throw new AppError('insufficient_credits', `This challenge takes ${which}. You have $${toUsd(balance).toFixed(2)}.${feeNote} Choose a smaller stake.`, HttpStatus.PAYMENT_REQUIRED, {
          balance: toUsd(balance),
          stake: toUsd(amount),
          fee: toUsd(fee),
          bucket,
        });
      }
      await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind: 'staked', amount: -amount, ref, bucket }).execute();
      if (fee > 0n) await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind: 'join_fee', amount: -fee, ref: feeRef, bucket }).execute();
      // Only when this stake is what crossed the line, so it isn't repeated on every join.
      const after = balance - amount - fee;
      return balance >= low && after < low ? after : null;
    });
    if (left !== null && left !== undefined) this.events.emit(Events.CreditsLow, { userId, balance: left } satisfies CreditsLowEvent);
  }

  /**
   * Takes a fee from one bucket, under the same per-person lock as staking. Refuses (402) if the
   * bucket can't cover it. Idempotent by `ref`. Pass `manager` to run inside the caller's transaction,
   * so the fee and whatever it pays for commit together.
   */
  async charge(userId: string, amount: bigint, ref: string, challengeId: string | null, kind: CreditKind, bucket: CreditBucket, what: string, manager?: EntityManager) {
    const run = async (m: EntityManager) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`credits:${userId}`]);
      if (await m.findOneBy(CreditEntry, { ref })) return;
      const balance = await this.balance(userId, m, bucket);
      if (balance < amount) {
        const which = bucket === 'bought' ? 'bought credits' : 'welcome credits';
        throw new AppError('insufficient_credits', `${what} costs ${credits(amount)} in ${which}. You have ${credits(balance > 0n ? balance : 0n)}.`, HttpStatus.PAYMENT_REQUIRED, {
          balance: toUsd(balance),
          fee: toUsd(amount),
          bucket,
        });
      }
      await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind, amount: -amount, ref, bucket }).execute();
    };
    return manager ? run(manager) : this.data.transaction(run);
  }

  /**
   * Pays into a bought-credit challenge's sponsor pool, plus an organization's fee, from bought
   * credits, and adds it to the challenge's pool in the same transaction. Locked per person and
   * idempotent by `ref`: the same ref never takes credits twice. The challenge must still be open
   * or live and not past its end, checked with its row locked so settlement can't start meanwhile.
   * `ref` defaults to the publisher's pool for the challenge.
   */
  async sponsor(userId: string, challengeId: string, amount: bigint, fee = 0n, ref = `sponsor:${challengeId}`) {
    await this.data.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`credits:${userId}`]);
      if (await m.findOneBy(CreditEntry, { ref })) return;
      const [row] = (await m.query('SELECT status, ends_at FROM challenges WHERE id = $1 FOR UPDATE', [challengeId])) as { status: string; ends_at: Date }[];
      if (!row || !['open', 'live'].includes(row.status) || new Date(row.ends_at) <= new Date()) {
        throw new AppError('sponsorship_closed', 'Sponsorship is closed for this challenge.', HttpStatus.CONFLICT);
      }
      const balance = await this.balance(userId, m, 'bought');
      if (balance < amount + fee) {
        const feeNote = fee > 0n ? ` That's ${credits(amount)} for the pool plus the ${credits(fee)} organization fee.` : '';
        throw new AppError('insufficient_credits', `Sponsor pools are paid in bought credits. You need ${credits(amount + fee)} and have ${credits(balance)}.${feeNote} Buy credits or lower the amount.`, HttpStatus.PAYMENT_REQUIRED, {
          balance: toUsd(balance),
          pool: toUsd(amount),
          fee: toUsd(fee),
          bucket: 'bought',
        });
      }
      await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind: 'sponsored', amount: -amount, ref, bucket: 'bought' }).execute();
      if (fee > 0n) await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind: 'sponsor_fee', amount: -fee, ref: `fee:${ref}`, bucket: 'bought' }).execute();
      await m.query('UPDATE challenges SET sponsor_pool = sponsor_pool + $1 WHERE id = $2', [amount.toString(), challengeId]);
    });
  }

  /**
   * Gives every sponsor of a challenge their part of the pool back, and their organization fees
   * too when `withFee` (a cancelled challenge). Idempotent. Returns the pool amount refunded.
   */
  async refundSponsor(challengeId: string, withFee: boolean, manager: EntityManager = this.entries.manager) {
    const paid = await manager.findBy(CreditEntry, { challengeId, kind: In(withFee ? ['sponsored', 'sponsor_fee'] : ['sponsored']) });
    let pool = 0n;
    for (const e of paid) {
      await this.add(e.userId, 'refund', -e.amount, `back:${e.ref}`, challengeId, manager, 'bought');
      if (e.kind === 'sponsored') pool += -e.amount;
    }
    // Shown as "Reclaimed" on the sponsor's and the organization's lists.
    if (paid.length) await manager.query(`UPDATE sponsor_contributions SET reclaimed = true WHERE challenge_id = $1 AND wallet = 'credits'`, [challengeId]);
    return pool;
  }

  /**
   * Credits that can be withdrawn: the bought bucket, which includes winnings from bought-credit
   * challenges. Withdrawals already asked for have left it. Welcome credits never count.
   */
  async cashable(userId: string, manager: EntityManager = this.entries.manager) {
    return (await this.withdrawable(userId, manager)).cashable;
  }

  /** Bought balance, the part of it still on hold, and what can be withdrawn now. */
  async withdrawable(userId: string, manager: EntityManager = this.entries.manager) {
    const bought = await this.balance(userId, manager, 'bought');
    const { held, until } = await this.holds(userId, manager);
    const free = bought - held;
    return { bought, held: held < bought ? held : bought > 0n ? bought : 0n, heldUntil: held > 0n ? until : null, cashable: free > 0n ? free : 0n };
  }

  /** Recent card and bank purchases still inside their hold. */
  async holds(userId: string, manager: EntityManager = this.entries.manager) {
    const since = new Date(Date.now() - Math.max(CARD_HOLD_DAYS, BANK_HOLD_DAYS, NEW_ACCOUNT_HOLD_HOURS / 24) * DAY_MS);
    const [user] = (await manager.query('SELECT created_at FROM users WHERE id = $1', [userId])) as { created_at: Date }[];
    const accountAgeMs = user ? Date.now() - new Date(user.created_at).getTime() : 0;
    const rows = await manager.find(CreditEntry, { where: { userId, bucket: 'bought', kind: In(['purchase', 'chargeback']), createdAt: MoreThan(since) } });
    const reversed = new Set(rows.filter((r) => r.kind === 'chargeback').map((r) => r.ref.replace(/^chargeback:/, '')));
    return heldCredits(rows.filter((r) => r.kind === 'purchase'), reversed, Date.now(), accountAgeMs);
  }

  staked(ref: string) {
    return this.entries.existsBy({ ref });
  }

  list(userId: string, before?: string) {
    return this.entries.find({ where: { userId, ...(before ? { createdAt: LessThan(new Date(before)) } : {}) }, order: { createdAt: 'DESC' }, take: 100 });
  }
}
