import { HttpStatus, Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, LessThan, Repository, type EntityManager } from 'typeorm';
import { AppError } from '../../common/errors.js';
import { Events, type UserEvent } from '../../common/events.js';
import { toUnits, toUsd } from '../../common/money.js';
import { CreditEntry, type CreditKind } from '../payments/entities/payment.entities.js';

/** Every new account starts with this much, in dollars, to stake on credit challenges. */
export const WELCOME_CREDITS = 100;

export const CREDIT_LABEL: Record<CreditKind, string> = {
  welcome: 'Welcome credits',
  staked: 'Credits staked',
  payout: 'Credits returned',
  refund: 'Credits refunded',
};

/**
 * Welcome credits: play money that only credit challenges accept. They never touch the escrow,
 * so they can't be withdrawn, sent or cashed out, and anything won with them stays credits.
 */
@Injectable()
export class CreditsService {
  constructor(
    @InjectRepository(CreditEntry) private readonly entries: Repository<CreditEntry>,
    private readonly data: DataSource,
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

  /** Idempotent: a ref that's already recorded is left alone. */
  async add(userId: string, kind: CreditKind, amount: bigint, ref: string, challengeId: string | null = null) {
    await this.entries.createQueryBuilder().insert().values({ userId, challengeId, kind, amount, ref }).orIgnore().execute();
  }

  /**
   * Takes a stake from the balance and returns what was taken. Spends are serialised per person,
   * so two joins at once can't use the same credits; repeating a ref takes nothing more.
   */
  async stake(userId: string, amount: bigint, ref: string, challengeId: string) {
    return this.data.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`credits:${userId}`]);
      const done = await m.findOneBy(CreditEntry, { ref });
      if (done) return -done.amount;
      const balance = await this.balance(userId, m);
      if (balance < amount) {
        throw new AppError('insufficient_credits', `You have $${toUsd(balance).toFixed(2)} in credits. Choose a smaller stake.`, HttpStatus.PAYMENT_REQUIRED, {
          balance: toUsd(balance),
        });
      }
      await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId, kind: 'staked', amount: -amount, ref }).execute();
      return amount;
    });
  }

  staked(ref: string) {
    return this.entries.existsBy({ ref });
  }

  list(userId: string, before?: string) {
    return this.entries.find({ where: { userId, ...(before ? { createdAt: LessThan(new Date(before)) } : {}) }, order: { createdAt: 'DESC' }, take: 100 });
  }
}
