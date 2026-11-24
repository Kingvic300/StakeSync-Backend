import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { DataSource, In, LessThan, Repository } from 'typeorm';
import { AppError, errMsg, notFound, unavailable } from '../../common/errors.js';
import { Events, type TamperingEvent } from '../../common/events.js';
import { toUsd, USDC } from '../../common/money.js';
import { LogsService } from '../../core/logs/logs.service.js';
import { SettingsService } from '../../core/settings.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CreditEntry, Deposit, Purchase } from '../payments/entities/payment.entities.js';
import { User } from '../users/entities/user.entities.js';
import { CreditsService } from './credits.service.js';
import { buyRateProblem, FxService } from './fx.service.js';
import { RefundCasesService } from './refund-cases.service.js';

/** Pending checkouts older than this are given up on by the reconciliation sweep. */
const EXPIRE_AFTER_MS = 48 * 3600_000;

const BASE = 'https://api.paystack.co';
/** Smallest and largest card top-up, in credits (1 credit = $0.10). */
export const MIN_PURCHASE = 1;
export const MAX_PURCHASE = 500;

/** Webhook events handed to the deposits and withdrawals services (each reads the details back from Paystack). */
export const PAYSTACK_ACCOUNT_CHARGE = 'paystack.account_charge';
export const PAYSTACK_TRANSFER = 'paystack.transfer';
/** A card or bank payment was charged back or refunded and its credits taken back: open withdrawals are cancelled. */
export const PAYSTACK_REVERSAL = 'paystack.reversal';
export interface ReversalEvent {
  userId: string;
  reference: string;
  kind: 'disputed' | 'refunded';
}

/**
 * The credit entry ref for a checkout purchase. Paid by bank transfer on the checkout page it's
 * `paystack-transfer:`, held 7 days like other bank transfers; anything else (card, USSD, bank) is
 * `paystack:`, held 14 days.
 */
export const purchaseRef = (reference: string, channel?: string) => (channel === 'bank_transfer' ? `paystack-transfer:${reference}` : `paystack:${reference}`);

/** The transaction reference in any Paystack event: charges carry it directly, refunds and disputes nest it. */
export function eventReference(data: Record<string, unknown> | undefined): string | null {
  if (!data) return null;
  const tx = data.transaction as { reference?: unknown } | undefined;
  const ref = data.reference ?? data.transaction_reference ?? tx?.reference;
  return typeof ref === 'string' && ref ? ref : null;
}

/**
 * Per-member account numbers (Dedicated Virtual Accounts) and automatic payouts (Transfers) need a
 * registered business on Paystack. Each has its own switch, off by default.
 */
/** The HTTP status Paystack itself answered with, when a call was refused (0 if it never answered). */
export const upstreamStatus = (e: unknown) => (e instanceof AppError && typeof e.details?.upstream === 'number' ? e.details.upstream : 0);

export const paystackAccountsEnabled = () => paystackEnabled() && process.env.PAYSTACK_DVA_ENABLED === 'true';
export const paystackTransfersEnabled = () => paystackEnabled() && process.env.PAYSTACK_TRANSFERS_ENABLED === 'true';

/** Card top-ups are live only with a key and PAYSTACK_ENABLED=true; otherwise the apps show "Coming soon". */
export const paystackEnabled = () => Boolean(process.env.PAYSTACK_SECRET_KEY) && process.env.PAYSTACK_ENABLED === 'true';

/**
 * What one credit costs at checkout. Paystack charges in the merchant's currency (NGN unless USD
 * is enabled on the account), so the rate is set here: CREDIT_PRICE in major units, e.g. 1600 = ₦1,600.
 */
export function creditPrice() {
  const currency = (process.env.PAYSTACK_CURRENCY || 'NGN').toUpperCase();
  const perCredit = Number(process.env.CREDIT_PRICE || (currency === 'USD' ? 1 : 1600));
  if (!Number.isFinite(perCredit) || perCredit <= 0) throw unavailable('Buying credits is being set up. Please try again later.');
  /** Paystack amounts are in the currency's subunit (kobo, cents). */
  return { currency, perCredit, minorPerCredit: BigInt(Math.round(perCredit * 100)) };
}

/** Credits (6-decimal units) bought by `amountMinor` at `minorPerCredit`. Rounds down. */
export const creditsFor = (amountMinor: bigint, minorPerCredit: bigint) => (amountMinor * USDC) / minorPerCredit;

/** Paystack signs webhooks with HMAC-SHA512 of the raw body, keyed by the secret key. */
export function validSignature(raw: Buffer, signature: string | undefined, secret: string) {
  if (!signature) return false;
  const want = createHmac('sha512', secret).update(raw).digest('hex');
  const a = Buffer.from(want);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

interface PaystackTx {
  status: string;
  reference: string;
  amount: number;
  currency: string;
  /** How it was paid on the checkout page: card, bank_transfer, ussd, bank… */
  channel?: string;
  metadata?: { userId?: string } | string | null;
}

/** Thrown when what Paystack collected doesn't match the purchase we recorded. Never retried. */
const mismatch = () =>
  new AppError('payment_mismatch', 'This payment needs a manual check. Email stakesync2@gmail.com with its reference.', HttpStatus.CONFLICT);

/**
 * Card top-ups through Paystack. Paystack holds the naira; we only add credits. Every checkout is
 * recorded first as a `Purchase` with the price locked in. Credits are added only after we read the
 * transaction back from Paystack with the secret key and it matches that record exactly: reference,
 * owner, currency and amount. Each purchase credits once.
 */
@Injectable()
export class PaystackService {
  private readonly log = new Logger('Paystack');
  private sweeping = false;

  constructor(
    private readonly credits: CreditsService,
    private readonly config: ConfigService,
    private readonly logs: LogsService,
    private readonly data: DataSource,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Purchase) private readonly purchases: Repository<Purchase>,
    @Optional() private readonly events?: EventEmitter2,
    @Optional() private readonly settings?: SettingsService,
    @Optional() private readonly fx?: FxService,
    @Optional() private readonly cases?: RefundCasesService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private secret() {
    const key = process.env.PAYSTACK_SECRET_KEY;
    if (!key || !paystackEnabled()) throw unavailable('Buying credits is coming soon.');
    return key;
  }

  /** Calls Paystack's API with the secret key. Also used for account numbers, bank lookups and transfers. */
  async call<T>(path: string, init: RequestInit = {}) {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${this.secret()}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      this.log.warn(`${path}: ${errMsg(e)}`);
      throw unavailable('We couldn’t reach the payment provider. Please try again.');
    }
    const body = (await res.json().catch(() => null)) as { status?: boolean; message?: string; data?: T } | null;
    if (!res.ok || !body?.status) {
      this.log.warn(`${path}: ${res.status} ${body?.message ?? ''}`);
      throw new AppError('payment_failed', body?.message ?? 'The payment provider refused this request.', HttpStatus.BAD_GATEWAY, { upstream: res.status });
    }
    return body.data as T;
  }

  /**
   * What one credit costs by card. In naira, the buy rate set in admin settings wins over
   * CREDIT_PRICE, the same rate bank transfers use, so both ways always charge the same.
   */
  async price() {
    const p = creditPrice();
    if (p.currency !== 'NGN') return p;
    const rate = (await this.settings?.rates())?.ngnPerCreditBuy;
    return rate && Number.isFinite(rate) && rate > 0 ? { currency: p.currency, perCredit: rate, minorPerCredit: BigInt(Math.round(rate * 100)) } : p;
  }

  /**
   * Naira (or other currency) in the Paystack account, in the currency's subunit: what's there to pay
   * naira withdrawals. Null when Paystack is off or didn't answer.
   */
  async balance(): Promise<{ currency: string; minor: bigint }[] | null> {
    if (!paystackEnabled() || !process.env.PAYSTACK_SECRET_KEY) return null;
    try {
      const rows = await this.call<{ currency: string; balance: number }[]>('/balance');
      return rows.map((r) => ({ currency: r.currency, minor: BigInt(Math.round(r.balance)) }));
    } catch {
      return null;
    }
  }

  /** What the apps show on the Buy credits sheet. */
  async info() {
    if (!paystackEnabled()) return { card: false as const };
    const p = await this.price();
    return { card: true as const, currency: p.currency, pricePerCredit: p.perCredit, min: MIN_PURCHASE, max: MAX_PURCHASE };
  }

  /** Starts a card payment and returns Paystack's checkout page. */
  async start(userId: string, credits: number) {
    if (!Number.isInteger(credits) || credits < MIN_PURCHASE || credits > MAX_PURCHASE) {
      throw new AppError('invalid_amount', `Buy between ${MIN_PURCHASE} and ${MAX_PURCHASE} credits at a time.`);
    }
    const user = await this.users.findOneBy({ id: userId });
    if (!user) throw notFound('account');
    if (!user.email || !user.emailVerifiedAt) throw new AppError('email_required', 'Confirm your email first. Paystack sends your receipt there.', HttpStatus.FORBIDDEN);
    if (user.status !== 'active') throw new AppError('account_restricted', 'Your account is under review, so buying credits is paused.', HttpStatus.FORBIDDEN);
    const { currency, perCredit, minorPerCredit } = await this.price();
    if (currency === 'NGN' && this.fx) {
      const market = await this.fx.market();
      const problem = buyRateProblem(perCredit, market);
      if (problem) {
        this.fx.alert('buy', problem, perCredit, market);
        throw unavailable('Buying credits with naira is paused while we update the exchange rate. Please try again later.');
      }
    }
    const reference = `ss_${randomUUID().replace(/-/g, '')}`;
    const amountMinor = minorPerCredit * BigInt(credits);
    // Recorded before the checkout exists, so settlement compares against what we asked for.
    const purchase = await this.purchases.save(
      this.purchases.create({ userId, reference, currency, amountMinor, credits: BigInt(credits) * USDC, status: 'pending', paidMinor: null, detail: null, settledAt: null }),
    );
    const appUrl = this.config.get<string>('appUrl') ?? '';
    try {
      const data = await this.call<{ authorization_url: string; reference: string }>('/transaction/initialize', {
        method: 'POST',
        body: JSON.stringify({
          email: user.email,
          amount: amountMinor.toString(),
          currency,
          reference,
          // Paystack adds ?trxref=…&reference=… when it sends the person back.
          callback_url: `${appUrl}/wallet`,
          metadata: { userId, credits, cancel_action: `${appUrl}/wallet` },
        }),
      });
      return { authorizationUrl: data.authorization_url, reference };
    } catch (e) {
      await this.purchases.update({ id: purchase.id, status: 'pending' }, { status: 'failed', detail: 'Checkout could not be opened.' });
      throw e;
    }
  }

  /**
   * Reads the transaction from Paystack and adds the credits if it succeeded and matches the
   * recorded purchase exactly. Idempotent. With `userId`, only the person who paid can check it.
   */
  async settle(reference: string, userId?: string) {
    if (!/^[\w.=-]{6,100}$/.test(reference)) throw notFound('payment');
    const purchase = await this.purchases.findOneBy({ reference });
    if (!purchase || (userId && purchase.userId !== userId)) throw notFound('payment');
    if (purchase.status === 'paid') return { status: 'success' as const, credits: toUsd(purchase.credits) };
    if (purchase.status === 'mismatch') throw mismatch();
    if (purchase.status === 'disputed' || purchase.status === 'refunded') return { status: 'failed' as const };

    const tx = await this.call<PaystackTx>(`/transaction/verify/${encodeURIComponent(reference)}`);
    let meta: { userId?: string } = {};
    try {
      meta = typeof tx.metadata === 'string' ? (JSON.parse(tx.metadata || '{}') as { userId?: string }) : (tx.metadata ?? {});
    } catch {
      meta = {};
    }
    if (tx.reference !== reference) throw notFound('payment');
    if (tx.status !== 'success') {
      // 'abandoned' means the checkout is still open and can be paid later; only a hard failure is final.
      if (tx.status === 'failed' || tx.status === 'reversed') {
        await this.purchases.update({ id: purchase.id, status: 'pending' }, { status: 'failed', detail: `Paystack: ${tx.status}` });
        return { status: 'failed' as const };
      }
      return { status: tx.status === 'abandoned' ? ('failed' as const) : ('pending' as const) };
    }

    const paid = BigInt(tx.amount);
    const problems = [
      meta.userId !== purchase.userId && 'owner',
      tx.currency?.toUpperCase() !== purchase.currency && 'currency',
      paid !== purchase.amountMinor && 'amount',
    ].filter(Boolean);
    if (problems.length) {
      const detail = `Paid ${paid} ${tx.currency}, expected ${purchase.amountMinor} ${purchase.currency}; mismatch on ${problems.join(', ')}`;
      await this.purchases.update({ id: purchase.id, status: In(['pending', 'expired']) }, { status: 'mismatch', paidMinor: paid, detail: detail.slice(0, 300) });
      this.logs.security('payment_mismatch', `Paystack payment ${reference} doesn't match its purchase: not credited`, {}, { reference, userId: purchase.userId, problems }, 'error');
      this.log.error(`payment ${reference}: ${detail}`);
      await this.cases?.open({
        provider: 'paystack',
        externalId: reference,
        userId: purchase.userId,
        amount: (Number(paid) / 100).toFixed(2),
        asset: (tx.currency || purchase.currency).toUpperCase(),
        reason: `Card payment doesn't match its checkout (${problems.join(', ')}); not credited.`,
      });
      // The buyer paid less or in another currency: their checkout was altered. An owner mismatch can't
      // say which account did it (it may be the victim's purchase), and overpaying harms nobody: both
      // are left to the manual check.
      if (!problems.includes('owner') && (problems.includes('currency') || paid < purchase.amountMinor)) {
        this.events?.emit(Events.AccountTampering, {
          userId: purchase.userId,
          event: 'payment_mismatch',
          reason: "a card payment for credits was changed so it doesn't match what you bought",
        } satisfies TamperingEvent);
      }
      throw mismatch();
    }

    await this.data.transaction(async (m) => {
      // Only one settlement wins; a replayed webhook or a second tab finds it already paid.
      // An expired checkout that was paid late still counts.
      const res = await m.update(Purchase, { id: purchase.id, status: In(['pending', 'expired']) }, { status: 'paid', paidMinor: paid, settledAt: new Date() });
      if (res.affected) await this.credits.add(purchase.userId, 'purchase', purchase.credits, purchaseRef(reference, tx.channel), null, m, 'bought');
    });
    return { status: 'success' as const, credits: toUsd(purchase.credits) };
  }

  /**
   * Signed webhook: charge.success settles the payment (read back from Paystack, not trusted as sent).
   * A permanent problem (unknown reference, mismatch) is acknowledged so Paystack stops sending it;
   * anything transient fails the request, so Paystack retries it.
   */
  async webhook(raw: Buffer | undefined, signature: string | undefined) {
    if (!raw || !validSignature(raw, signature, this.secret())) {
      this.logs.security('paystack_bad_signature', 'Paystack webhook with an invalid signature', {}, {}, 'error');
      throw new AppError('bad_signature', 'Invalid signature.', HttpStatus.UNAUTHORIZED);
    }
    let event: { event?: string; data?: Record<string, unknown> & { channel?: string } };
    try {
      event = JSON.parse(raw.toString('utf8')) as typeof event;
    } catch {
      return { received: true };
    }
    const reference = eventReference(event.data);
    if (!reference) return { received: true };
    try {
      if (event.event === 'charge.dispute.create') {
        await this.reverse(reference, 'disputed');
      } else if (event.event === 'refund.processed') {
        await this.reverse(reference, 'refunded');
      } else if (event.event === 'charge.success') {
        // A card checkout we started, or a bank transfer into someone's own account number.
        if (await this.purchases.findOneBy({ reference })) await this.settle(reference);
        else if (event.data?.channel === 'dedicated_nuban') await this.events?.emitAsync(PAYSTACK_ACCOUNT_CHARGE, { reference });
      } else if (event.event === 'transfer.success' || event.event === 'transfer.failed' || event.event === 'transfer.reversed') {
        await this.events?.emitAsync(PAYSTACK_TRANSFER, { reference });
      }
    } catch (e) {
      const status = e instanceof HttpException ? e.getStatus() : 500;
      this.log.warn(`webhook ${event.event} ${reference}: ${errMsg(e)}`);
      if (status >= 500) throw e;
    }
    return { received: true };
  }

  /**
   * A card payment (or a bank transfer into a member's account number) was charged back or refunded.
   * Takes the credits it bought back out of the bought bucket (the balance may go below zero), then
   * cancels the person's open withdrawals and pauses the account. Idempotent: the chargeback entry's
   * ref is unique, so a repeated event does nothing.
   */
  async reverse(reference: string, kind: 'disputed' | 'refunded') {
    const purchase = await this.purchases.findOneBy({ reference });
    let userId: string;
    let credits: bigint;
    let creditRef: string;
    if (purchase) {
      if (!['paid', 'disputed', 'refunded'].includes(purchase.status)) return;
      ({ userId, credits } = purchase);
      // Whichever way it was paid on the checkout page.
      const entry = await this.data.getRepository(CreditEntry).findOneBy({ ref: In([purchaseRef(reference, 'card'), purchaseRef(reference, 'bank_transfer')]) });
      creditRef = entry?.ref ?? purchaseRef(reference, 'card');
    } else {
      const deposit = await this.data.getRepository(Deposit).findOneBy({ provider: 'paystack', externalId: reference });
      if (!deposit) {
        this.log.warn(`${kind} for unknown reference ${reference}: nothing to take back`);
        return;
      }
      ({ userId, credits } = deposit);
      creditRef = `deposit:paystack:${reference}`;
    }
    const fresh = await this.data.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`credits:${userId}`]);
      if (purchase) await m.update(Purchase, { id: purchase.id, status: 'paid' }, { status: kind, detail: `Paystack: ${kind === 'disputed' ? 'charged back' : 'refunded'}` });
      const res = await m
        .createQueryBuilder()
        .insert()
        .into(CreditEntry)
        .values({ userId, challengeId: null, kind: 'chargeback', bucket: 'bought', amount: -credits, ref: `chargeback:${creditRef}` })
        .orIgnore()
        .execute();
      return Boolean(res.identifiers.length && res.identifiers[0]);
    });
    if (!fresh) return;
    const what = kind === 'disputed' ? 'charged back' : 'refunded';
    this.logs.security('payment_reversed', `Paystack payment ${reference} was ${what}: ${toUsd(credits)} credits taken back`, {}, { reference, userId, kind }, 'error');
    await this.events?.emitAsync(PAYSTACK_REVERSAL, { userId, reference, kind } satisfies ReversalEvent);
    await this.notifications?.notify(userId, {
      kind: 'problem',
      title: `${toUsd(credits).toLocaleString('en-US', { maximumFractionDigits: 2 })} credits taken back`,
      body: `A payment you made for credits was ${what}, so the credits it bought were removed and any open withdrawals were cancelled. If this is a mistake, appeal and a person will review it.`,
      href: '/wallet',
      dedupeKey: `reversal:${reference}`,
      email: true,
    });
    this.events?.emit(Events.AccountTampering, {
      userId,
      event: 'payment_reversed',
      reason: `a payment for credits was ${what}`,
    } satisfies TamperingEvent);
  }

  /**
   * Reconciliation: re-checks checkouts still pending with Paystack, so a missed or failed webhook
   * never leaves a paid purchase without its credits. Gives up on ones open for 48 hours.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async reconcile() {
    if (!paystackEnabled() || this.sweeping || process.env.SCHEDULED_JOBS === 'false') return;
    this.sweeping = true;
    try {
      const due = await this.purchases.find({ where: { status: 'pending', createdAt: LessThan(new Date(Date.now() - 2 * 60_000)) }, order: { createdAt: 'ASC' }, take: 50 });
      for (const p of due) {
        const old = Date.now() - p.createdAt.getTime() > EXPIRE_AFTER_MS;
        try {
          const r = await this.settle(p.reference);
          if (r.status !== 'success' && old) await this.expire(p.id);
        } catch (e) {
          this.log.warn(`reconcile ${p.reference}: ${errMsg(e)}`);
          // Still failing after 48 hours: stop retrying, so it can't crowd out newer checkouts. A late
          // charge.success webhook still settles it (settle reads any status but paid/mismatch).
          if (old) await this.expire(p.id);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  private expire(id: string) {
    return this.purchases.update({ id, status: 'pending' }, { status: 'expired', detail: 'Not paid within 48 hours.' });
  }
}
