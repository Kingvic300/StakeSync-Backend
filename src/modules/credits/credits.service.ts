import { HttpStatus, Injectable } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, LessThan, Repository, type EntityManager } from 'typeorm';
import { AppError } from '../../common/errors.js';
import { Events, type CreditsLowEvent, type UserEvent } from '../../common/events.js';
import { toUnits, toUsd } from '../../common/money.js';
import { CreditEntry, type CreditKind } from '../payments/entities/payment.entities.js';

/** Every new account starts with this much, in dollars, to stake on credit challenges. */
export const WELCOME_CREDITS = 100;

/** Below this many credits (in dollars), people get a heads-up that they're running low. */
export const LOW_CREDITS = 10;

export const CREDIT_LABEL: Record<CreditKind, string> = {
  welcome: 'Welcome credits',
  purchase: 'Credits bought',
  staked: 'Credits staked',
  join_fee: 'Joining fee',
  payout: 'Credits returned',
  refund: 'Credits refunded',
  grant: 'Credits granted',
};

/**
 * Welcome credits: play money that only credit challenges accept. They never touch the escrow,
 * so they can't be withdrawn, sent or cashed out, and anything won with them stays credits.
 * Credit challenges follow the same fee model as USDC ones: a joining fee on top of the stake,
 * and the platform share of forfeits is removed at settlement.
 */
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

  async balance(userId: string, manager: EntityManager = this.entries.manager) {
    const r = await manager
      .createQueryBuilder(CreditEntry, 'e')
      .select('COALESCE(SUM(e.amount), 0)', 'sum')
      .where('e.user_id = :userId', { userId })
      .getRawOne<{ sum: string }>();
    return BigInt(r?.sum ?? '0');
  }

  /**
   * Idempotent: a ref that's already recorded is left alone. Pass `manager` to write inside a
   * caller's transaction, so the entry commits or rolls back with the rest of the settlement.
   */
  async add(userId: string, kind: CreditKind, amount: bigint, ref: string, challengeId: string | null = null, manager: EntityManager = this.entries.manager) {
    await manager.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind, amount, ref }).orIgnore().execute();
  }

  /**
   * Takes a stake plus its joining fee from the balance, as two entries in one transaction.
   * Spends are serialised per person, so two joins at once can't use the same credits; repeating
   * a ref takes nothing more. `feeRef` must be unique per join, like `ref`.
   */
  async stake(userId: string, amount: bigint, ref: string, challengeId: string, fee = 0n, feeRef = `fee:${ref}`) {
    const low = toUnits(LOW_CREDITS);
    const left = await this.data.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`credits:${userId}`]);
      const done = await m.findOneBy(CreditEntry, { ref });
      if (done) return;
      const balance = await this.balance(userId, m);
      if (balance < amount + fee) {
        const feeNote = fee > 0n ? ` You need $${toUsd(amount + fee).toFixed(2)}: the $${toUsd(amount).toFixed(2)} stake plus the $${toUsd(fee).toFixed(2)} joining fee.` : '';
        throw new AppError('insufficient_credits', `You have $${toUsd(balance).toFixed(2)} in credits.${feeNote} Choose a smaller stake.`, HttpStatus.PAYMENT_REQUIRED, {
          balance: toUsd(balance),
          stake: toUsd(amount),
          fee: toUsd(fee),
        });
      }
      await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind: 'staked', amount: -amount, ref }).execute();
      if (fee > 0n) await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind: 'join_fee', amount: -fee, ref: feeRef }).execute();
      // Only when this stake is what crossed the line, so it isn't repeated on every join.
      const after = balance - amount - fee;
      return balance >= low && after < low ? after : null;
    });
    if (left !== null && left !== undefined) this.events.emit(Events.CreditsLow, { userId, balance: left } satisfies CreditsLowEvent);
  }

  /**
   * Credits that could be cashed out: only what was bought, and never more than the balance.
   * Welcome credits and winnings stay credits. (Cash-out itself opens with card top-ups.)
   */
  async cashable(userId: string, balance?: bigint) {
    const r = await this.entries
      .createQueryBuilder('e')
      .select('COALESCE(SUM(e.amount), 0)', 'sum')
      .where("e.user_id = :userId AND e.kind = 'purchase'", { userId })
      .getRawOne<{ sum: string }>();
    const bought = BigInt(r?.sum ?? '0');
    const have = balance ?? (await this.balance(userId));
    return bought < have ? (bought > 0n ? bought : 0n) : have > 0n ? have : 0n;
  }

  staked(ref: string) {
    return this.entries.existsBy({ ref });
  }

  list(userId: string, before?: string) {
    return this.entries.find({ where: { userId, ...(before ? { createdAt: LessThan(new Date(before)) } : {}) }, order: { createdAt: 'DESC' }, take: 100 });
  }
}
