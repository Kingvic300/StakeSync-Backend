import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { StrKey } from '@stellar/stellar-sdk';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../common/errors.js';
import { stellarDepositAccount } from './stellar-deposits.js';

/**
 * Linq's B2B onramp: a member pays naira by bank transfer and Linq sends USDC on Stellar to our
 * deposit account (the treasury). Same provider and calls as Veil's wraith backend.
 *
 * Linq has no sandbox. Every call here moves real money, so it only runs against Stellar mainnet.
 *
 * NIN rule: the NIN is passed straight to Linq in one request body. It is never stored, logged,
 * returned or put in any type that is persisted. It is Nigerian personal data under the NDPA, and
 * the cheapest way to hold it correctly is not to hold it.
 */

const DEFAULT_BASE_URL = 'https://confidential-brianna-uselinq-52e2b233.koyeb.app';
const baseUrl = () => (process.env.LINQ_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');

/** One attempt's ceiling, and everything one operation may spend including retries. */
const ATTEMPT_MS = 15_000;
const KYC_ATTEMPT_MS = 30_000;
const BUDGET_MS = 35_000;

/** On with LINQ_API_KEY, LINQ_ENABLED=true, a Stellar deposit account and Stellar mainnet. */
export const linqEnabled = () =>
  Boolean(process.env.LINQ_API_KEY?.trim()) && process.env.LINQ_ENABLED === 'true' && stellarDepositAccount() !== null && (process.env.STELLAR_NETWORK || 'mainnet') === 'mainnet';

/** Linq signs webhooks with HMAC-SHA256 of the raw body: `x-linq-signature: sha256=<hex>`. */
export const LINQ_SIGNATURE_HEADER = 'x-linq-signature';
export function validLinqSignature(raw: Buffer | undefined, signature: string | undefined, secret: string) {
  if (!raw || !signature || secret.length < 16) return false;
  const want = Buffer.from('sha256=' + createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

export interface LinqWebhookEvent {
  event: 'order.processing' | 'order.completed' | 'order.failed';
  orderId: string;
  amountStableCoin?: number;
  amountNGN?: number;
  txHash?: string;
  status?: string;
}

/** A verified body as an event, or null. The signature proves the sender, not the shape. */
export function parseLinqEvent(raw: Buffer): LinqWebhookEvent | null {
  try {
    const e = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    if (!e || typeof e !== 'object' || typeof e.orderId !== 'string' || !e.orderId) return null;
    if (e.event !== 'order.processing' && e.event !== 'order.completed' && e.event !== 'order.failed') return null;
    return e as unknown as LinqWebhookEvent;
  } catch {
    return null;
  }
}

/** Where an order stands, from Linq's status word. Linq's vocabulary is open, so unknown is pending. */
export function linqOutcome(status: string | null | undefined): 'paid' | 'failed' | 'pending' {
  const s = (status ?? '').toLowerCase();
  if (/settled|disbursed|complete|success|deliver/.test(s)) return 'paid';
  if (/fail|refund|cancel|revers|expire|timeout/.test(s)) return 'failed';
  return 'pending';
}

/** Our reference for a member at Linq. Stable for life: a changed reference is a stranger whose NIN is spent. */
export const linqCustomerRef = (userId: string) => `ss-${userId.replace(/-/g, '')}`;

export interface LinqCustomer {
  customerRef: string;
  verified: boolean;
}

export interface LinqOrder {
  orderId: string;
  customerRef: string;
  accountNumber: string;
  bankName: string;
  accountName: string;
  amountNgn: number;
  amountStableCoin: number;
  fee: number;
  expiresAt: string;
  status: string;
}

export interface LinqOrderStatus {
  orderId: string;
  status: string;
  amount?: number;
  amountNgn?: number;
}

class LinqFailure extends AppError {
  constructor(
    code: string,
    message: string,
    status: number,
    readonly transport: 'answered' | 'timeout' | 'unreachable',
    readonly existingCustomerRef?: string,
  ) {
    super(code, message, status);
  }
}

const str = (...v: unknown[]) => v.find((x): x is string => typeof x === 'string' && x.trim() !== '');

@Injectable()
export class LinqService {
  private readonly log = new Logger('Linq');

  private async call<T>(path: string, opts: { method?: 'GET' | 'POST'; body?: unknown; query?: Record<string, string>; auth?: boolean; timeoutMs?: number; deadline?: number; op: string }): Promise<T> {
    const url = new URL(`${baseUrl()}${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const left = opts.deadline ? opts.deadline - Date.now() : Infinity;
    const timeout = Math.max(1_000, Math.min(opts.timeoutMs ?? ATTEMPT_MS, left));
    let res: Response;
    try {
      res = await fetch(url, {
        method: opts.method ?? 'GET',
        headers: {
          Accept: 'application/json',
          ...(opts.auth === false ? {} : { 'X-API-Key': process.env.LINQ_API_KEY!.trim() }),
          ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      this.log.warn(`${opts.op}: ${timedOut ? 'timed out' : 'unreachable'}`);
      throw timedOut
        ? new LinqFailure('provider_timeout', 'The naira service took too long to answer. Please try again.', HttpStatus.GATEWAY_TIMEOUT, 'timeout')
        : new LinqFailure('provider_unreachable', 'The naira service is unreachable right now. Please try again shortly.', HttpStatus.BAD_GATEWAY, 'unreachable');
    }
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (res.ok) {
      // Some Linq responses wrap the payload in { data }.
      const b = body as { data?: unknown } | null;
      return (b && typeof b === 'object' && !Array.isArray(b) && 'data' in b && b.data !== undefined ? b.data : body) as T;
    }
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const code = str(b.code, b.errorCode, b.error_code) ?? (res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'provider_error' : 'provider_rejected');
    // Linq's own words name the real problem better than anything we'd invent; its name stays out.
    const message = (str(b.message, b.error) ?? `The naira service refused the request (${res.status}).`).replace(/linq(?:'s)?/gi, 'the naira service');
    this.log.warn(`${opts.op}: HTTP ${res.status} ${code}`);
    throw new LinqFailure(code, message, res.status >= 500 ? HttpStatus.BAD_GATEWAY : res.status, 'answered', str(b.customerRef, b.customer_ref));
  }

  /** Retries a provider 5xx or a dropped connection once, inside the budget. Never a 4xx or our own timeout. */
  private async retrying<T>(fn: () => Promise<T>, deadline: number): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const retry = e instanceof LinqFailure && (e.transport === 'unreachable' || (e.transport === 'answered' && e.getStatus() === HttpStatus.BAD_GATEWAY));
      if (!retry || Date.now() + 1_500 >= deadline) throw e;
      await new Promise((r) => setTimeout(r, 1_500));
      return fn();
    }
  }

  /**
   * One-time per person. Safe to repeat: Linq returns the existing customer. If the email is
   * already registered under another reference Linq names it, and that reference is the real one.
   */
  async provisionCustomer(p: { customerRef: string; firstName: string; lastName: string; email: string; phone: string }): Promise<LinqCustomer> {
    const deadline = Date.now() + BUDGET_MS;
    try {
      const c = await this.retrying(() => this.call<{ customerRef?: string; verified?: boolean }>('/b2b/customers', { method: 'POST', body: p, deadline, op: 'customer' }), deadline);
      return { customerRef: c?.customerRef || p.customerRef, verified: c?.verified === true };
    } catch (e) {
      const existing = e instanceof LinqFailure ? e.existingCustomerRef : undefined;
      if (!existing) throw e;
      const status = await this.customerStatus(existing).catch(() => null);
      return { customerRef: existing, verified: status?.verified ?? false };
    }
  }

  customerStatus(customerRef: string) {
    return this.call<{ customerRef: string; verified: boolean; status?: string }>('/b2b/customers/status', { query: { customerRef }, op: 'customer_status' });
  }

  /**
   * Verify by NIN, once per person ever. A provider failure may hide a success, so before any
   * resend we ask whether the customer is already verified; if we can't tell, we don't resend.
   */
  async submitKyc(customerRef: string, nin: string): Promise<{ verified: boolean; status: string }> {
    if (!/^\d{11}$/.test(nin)) throw new AppError('invalid_nin_format', 'A NIN is 11 digits.', HttpStatus.BAD_REQUEST);
    const deadline = Date.now() + BUDGET_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await this.call<{ verified?: boolean; status?: string }>('/b2b/customers/kyc', { method: 'POST', body: { customerRef, nin }, deadline, timeoutMs: KYC_ATTEMPT_MS, op: 'kyc' });
        return { verified: r?.verified === true, status: r?.status ?? '' };
      } catch (e) {
        const retryable = e instanceof LinqFailure && (e.transport === 'unreachable' || (e.transport === 'answered' && e.getStatus() >= 500));
        if (!retryable || attempt >= 3) throw e;
        const status = await this.customerStatus(customerRef).catch(() => null);
        if (!status) throw e;
        if (status.verified) return { verified: true, status: status.status ?? 'verified' };
        const wait = 1_000 * attempt;
        if (Date.now() + wait >= deadline) throw e;
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  /** Naira per USDC right now. Never cached: it's the number locked into the order. */
  async rate(): Promise<number> {
    const v = await this.call<unknown>('/onramprate', { auth: false, op: 'rate' });
    const n = typeof v === 'number' ? v : Number((v as { rate?: unknown } | null)?.rate ?? v);
    if (!Number.isFinite(n) || n <= 0) throw new AppError('provider_error', 'The naira service returned an unusable rate. Please try again.', HttpStatus.BAD_GATEWAY);
    return n;
  }

  /**
   * An order for `amountUsdc` USDC on Stellar, delivered to `walletAddress`. Returns the bank
   * account to pay. Not idempotent, but an unpaid order moves no money and lapses at expiresAt.
   */
  async createOrder(p: { customerRef: string; amountUsdc: number; walletAddress: string; rate: number }): Promise<LinqOrder> {
    // Linq pays by classic operation, which can't name a contract (C…) as its destination.
    if (!StrKey.isValidEd25519PublicKey(p.walletAddress)) throw new AppError('invalid_address', 'Deliveries must go to a classic G… Stellar account.', HttpStatus.BAD_REQUEST);
    if (!(p.amountUsdc > 0) || !(p.rate > 0)) throw new AppError('invalid_request', 'Amount and rate must be above zero.', HttpStatus.BAD_REQUEST);
    const deadline = Date.now() + BUDGET_MS;
    const o = await this.retrying(
      () =>
        this.call<LinqOrder>('/b2b/onramp', {
          method: 'POST',
          deadline,
          op: 'onramp_order',
          // { stellar: true } is USDC on Stellar. Chain is never inferred: Linq's default is Sui.
          body: { customerRef: p.customerRef, amountStableCoin: p.amountUsdc, currency: 'NGN', walletAddress: p.walletAddress, rate: p.rate, coin: { stellar: true } },
        }),
      deadline,
    );
    if (!o?.orderId || !o.accountNumber || !o.expiresAt) throw new AppError('provider_error', 'The naira service returned an incomplete order. Please try again.', HttpStatus.BAD_GATEWAY);
    return o;
  }

  /** Linq needs both ids, and answers the same 404 for someone else's order as for a missing one. */
  orderStatus(customerRef: string, orderId: string) {
    return this.call<LinqOrderStatus>('/b2b/onramp/status', { query: { customerRef, orderId }, op: 'onramp_status' });
  }
}
