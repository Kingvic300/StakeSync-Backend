import { HttpStatus, Injectable } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, LessThan, Repository, type EntityManager } from 'typeorm';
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
};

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
   * Pays a challenge's sponsor pool, plus an organization's fee, from bought credits. Locked and
   * idempotent like a stake: paying the same challenge's pool twice takes nothing more.
   */
  async sponsor(userId: string, challengeId: string, amount: bigint, fee = 0n) {
    await this.data.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`credits:${userId}`]);
      if (await m.findOneBy(CreditEntry, { ref: `sponsor:${challengeId}` })) return;
      const balance = await this.balance(userId, m, 'bought');
      if (balance < amount + fee) {
        const feeNote = fee > 0n ? ` That's the ${credits(amount)} pool plus the ${credits(fee)} organization fee.` : '';
        throw new AppError('insufficient_credits', `Sponsor pools are paid in bought credits. You need ${credits(amount + fee)} and have ${credits(balance)}.${feeNote} Buy credits or lower the pool.`, HttpStatus.PAYMENT_REQUIRED, {
          balance: toUsd(balance),
          pool: toUsd(amount),
          fee: toUsd(fee),
          bucket: 'bought',
        });
      }
      await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind: 'sponsored', amount: -amount, ref: `sponsor:${challengeId}`, bucket: 'bought' }).execute();
      if (fee > 0n) await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind: 'sponsor_fee', amount: -fee, ref: `sponsorfee:${challengeId}`, bucket: 'bought' }).execute();
    });
  }

  /**
   * Gives a challenge's sponsor pool back to whoever paid it, and the organization fee too when
   * `withFee` (a cancelled challenge). Idempotent. Returns the pool amount refunded.
   */
  async refundSponsor(challengeId: string, withFee: boolean, manager: EntityManager = this.entries.manager) {
    const paid = await manager.findOneBy(CreditEntry, { ref: `sponsor:${challengeId}` });
    if (paid) await this.add(paid.userId, 'refund', -paid.amount, `sponsorback:${challengeId}`, challengeId, manager, 'bought');
    const fee = withFee ? await manager.findOneBy(CreditEntry, { ref: `sponsorfee:${challengeId}` }) : null;
    if (fee) await this.add(fee.userId, 'refund', -fee.amount, `sponsorfeeback:${challengeId}`, challengeId, manager, 'bought');
    return paid ? -paid.amount : 0n;
  }

  /**
   * Credits that can be withdrawn: the bought bucket, which includes winnings from bought-credit
   * challenges. Withdrawals already asked for have left it. Welcome credits never count.
   */
  async cashable(userId: string, manager: EntityManager = this.entries.manager) {
    const bought = await this.balance(userId, manager, 'bought');
    return bought > 0n ? bought : 0n;
  }

  staked(ref: string) {
    return this.entries.existsBy({ ref });
  }

  list(userId: string, before?: string) {
    return this.entries.find({ where: { userId, ...(before ? { createdAt: LessThan(new Date(before)) } : {}) }, order: { createdAt: 'DESC' }, take: 100 });
  }
}
