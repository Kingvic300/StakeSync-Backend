import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Repository } from 'typeorm';
import { AppError, errMsg, notFound, unavailable } from '../../common/errors.js';
import { toUsd, USDC } from '../../common/money.js';
import { User } from '../users/entities/user.entities.js';
import { CreditsService } from './credits.service.js';

const BASE = 'https://api.paystack.co';
/** Smallest and largest card top-up, in credits (1 credit = $1). */
export const MIN_PURCHASE = 1;
export const MAX_PURCHASE = 500;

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
  metadata?: { userId?: string } | string | null;
}

/**
 * Card top-ups through Paystack. Credits are only added after we read the transaction back from
 * Paystack with the secret key, and they're worked out from the amount actually paid, so a
 * tampered checkout can't buy more than it paid for. Each reference credits once.
 */
@Injectable()
export class PaystackService {
  private readonly log = new Logger('Paystack');

  constructor(
    private readonly credits: CreditsService,
    private readonly config: ConfigService,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  private secret() {
    const key = process.env.PAYSTACK_SECRET_KEY;
    if (!key || !paystackEnabled()) throw unavailable('Buying credits is coming soon.');
    return key;
  }

  private async call<T>(path: string, init: RequestInit = {}) {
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
      throw new AppError('payment_failed', body?.message ?? 'The payment provider refused this request.', HttpStatus.BAD_GATEWAY);
    }
    return body.data as T;
  }

  /** What the apps show on the Buy credits sheet. */
  info() {
    if (!paystackEnabled()) return { card: false as const };
    const p = creditPrice();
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
    const { currency, minorPerCredit } = creditPrice();
    const reference = `ss_${randomUUID().replace(/-/g, '')}`;
    const appUrl = this.config.get<string>('appUrl') ?? '';
    const data = await this.call<{ authorization_url: string; reference: string }>('/transaction/initialize', {
      method: 'POST',
      body: JSON.stringify({
        email: user.email,
        amount: (minorPerCredit * BigInt(credits)).toString(),
        currency,
        reference,
        // Paystack adds ?trxref=…&reference=… when it sends the person back.
        callback_url: `${appUrl}/wallet`,
        metadata: { userId, credits, cancel_action: `${appUrl}/wallet` },
      }),
    });
    return { authorizationUrl: data.authorization_url, reference: data.reference };
  }

  /**
   * Reads the transaction from Paystack and adds the credits if it succeeded. Idempotent. With
   * `userId`, only the person who paid can check it.
   */
  async settle(reference: string, userId?: string) {
    if (!/^[\w.=-]{6,100}$/.test(reference)) throw notFound('payment');
    const tx = await this.call<PaystackTx>(`/transaction/verify/${encodeURIComponent(reference)}`);
    const meta = typeof tx.metadata === 'string' ? (JSON.parse(tx.metadata || '{}') as { userId?: string }) : (tx.metadata ?? {});
    const owner = meta.userId;
    if (!owner || (userId && owner !== userId)) throw notFound('payment');
    if (tx.status !== 'success') return { status: tx.status === 'abandoned' || tx.status === 'failed' ? ('failed' as const) : ('pending' as const) };
    const { currency, minorPerCredit } = creditPrice();
    if (tx.currency.toUpperCase() !== currency) {
      this.log.error(`payment ${reference} in ${tx.currency}, expected ${currency}: not credited`);
      throw new AppError('payment_mismatch', 'This payment needs a manual check. Email stakesync2@gmail.com with its reference.', HttpStatus.CONFLICT);
    }
    if (!(await this.users.existsBy({ id: owner }))) throw notFound('account');
    const units = creditsFor(BigInt(tx.amount), minorPerCredit);
    if (units > 0n) await this.credits.add(owner, 'purchase', units, `paystack:${reference}`);
    return { status: 'success' as const, credits: toUsd(units) };
  }

  /** Signed webhook: charge.success settles the payment (read back from Paystack, not trusted as sent). */
  async webhook(raw: Buffer | undefined, signature: string | undefined) {
    if (!raw || !validSignature(raw, signature, this.secret())) throw new AppError('bad_signature', 'Invalid signature.', HttpStatus.UNAUTHORIZED);
    const event = JSON.parse(raw.toString('utf8')) as { event?: string; data?: { reference?: string } };
    if (event.event === 'charge.success' && event.data?.reference) {
      await this.settle(event.data.reference).catch((e) => this.log.warn(`webhook ${event.data!.reference}: ${errMsg(e)}`));
    }
    return { received: true };
  }
}
