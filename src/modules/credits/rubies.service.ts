import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'node:crypto';
import { AppError, unavailable } from '../../common/errors.js';

/**
 * Rubies Microfinance Bank (Open API, https://developer.rubiesbank.io). Used for:
 * - a virtual account number per member, so a bank transfer to it buys credits;
 * - the bank list and name enquiry for payout accounts.
 * Payouts (fund transfer) stay manual until Rubies documents the request: admins send from the
 * Rubies dashboard and mark the withdrawal paid.
 *
 * The public docs leave response shapes and callback signing undocumented, so:
 * - responses are read defensively (`pick`), and anything unexpected is logged and refused;
 * - callbacks are never trusted on their own. They arrive on a secret URL, and every one is
 *   confirmed with /confirmcallbacktransaction before any credits are added.
 * Confirm the field names with Rubies on the sandbox before switching RUBIES_ENABLED on.
 */
export const rubiesEnabled = () => Boolean(process.env.RUBIES_SECRET_KEY) && process.env.RUBIES_ENABLED === 'true';

/** What a Rubies callback for a credit to a virtual account carries (per the docs' sample). */
export interface RubiesCallback {
  originatoraccountnumber?: string;
  amount?: string;
  originatorname?: string;
  service?: string;
  narration?: string;
  craccountname?: string;
  paymentreference?: string;
  sessionid?: string;
  bankname?: string;
  craccount?: string;
  bankcode?: string;
}

type Json = Record<string, unknown>;

/** First non-empty string at any of `keys`, at the top level or one level down (data, result…). */
export function pick(obj: unknown, keys: string[]): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Json;
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  for (const v of Object.values(o)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const hit = pick(v, keys);
      if (hit) return hit;
    }
  }
  return null;
}

/** "1,500.50" or "1500.5" naira to kobo. Null for anything that isn't a positive amount. */
export function nairaToKobo(amount: string | number | undefined | null): bigint | null {
  if (amount === undefined || amount === null) return null;
  const s = String(amount).replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const kobo = BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2));
  return kobo > 0n ? kobo : null;
}

@Injectable()
export class RubiesService {
  private readonly log = new Logger('Rubies');
  private banks: { at: number; list: { code: string; name: string }[] } | null = null;

  constructor(private readonly config: ConfigService) {}

  private get base() {
    return (process.env.RUBIES_BASE_URL || 'https://openapi.rubiesbank.io/v1').replace(/\/$/, '');
  }

  /** The callback URL carries this token; Rubies doesn't sign callbacks. */
  validCallbackToken(token: string | undefined) {
    const want = process.env.RUBIES_CALLBACK_TOKEN ?? '';
    if (!want || want.length < 24 || !token) return false;
    const a = Buffer.from(want);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  callbackUrl() {
    const api = (this.config.get<string>('apiUrl') ?? '').replace(/\/$/, '');
    return `${api}/api/credits/rubies/callback/${process.env.RUBIES_CALLBACK_TOKEN ?? ''}`;
  }

  private async call(path: string, body: Json): Promise<Json> {
    if (!rubiesEnabled()) throw unavailable('Bank transfers are being set up. Please try again later.');
    let res: Response;
    try {
      res = await fetch(`${this.base}/${path}`, {
        method: 'POST',
        headers: { Authorization: process.env.RUBIES_SECRET_KEY!, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      this.log.warn(`${path}: ${e instanceof Error ? e.message : String(e)}`);
      throw unavailable('We couldn’t reach the bank. Please try again.');
    }
    const json = (await res.json().catch(() => null)) as Json | null;
    const code = pick(json, ['responsecode', 'responseCode']);
    if (!res.ok || !json || code !== '00') {
      this.log.warn(`${path}: HTTP ${res.status}, code ${code ?? 'none'}, ${pick(json, ['responsemessage', 'responseMessage', 'message']) ?? ''}`);
      if (code === '-1') throw new AppError('bank_pending', 'The bank is still processing this. Try again in a minute.', HttpStatus.ACCEPTED);
      throw new AppError('bank_refused', pick(json, ['responsemessage', 'responseMessage', 'message']) ?? 'The bank refused this request.', HttpStatus.BAD_GATEWAY);
    }
    return json;
  }

  /** A virtual account that stays open and takes any amount, for one member. */
  async createVirtualAccount(name: string) {
    const json = await this.call('createvirtualaccount', {
      virtualaccountname: `Stake-Sync ${name}`.slice(0, 60),
      amount: '1',
      amountcontrol: 'VARIABLEAMOUNT',
      daysactive: Number(process.env.RUBIES_VA_DAYS || 3650),
      minutesactive: 0,
      callbackurl: this.callbackUrl(),
      singleuse: 'N',
    });
    const accountNumber = pick(json, ['virtualaccount', 'virtualaccountnumber', 'accountnumber', 'accountNumber']);
    if (!accountNumber || !/^\d{10}$/.test(accountNumber)) {
      this.log.error(`createvirtualaccount: no account number in the response: ${JSON.stringify(json).slice(0, 500)}`);
      throw unavailable('Bank transfers are being set up. Please try again later.');
    }
    return {
      accountNumber,
      accountName: pick(json, ['virtualaccountname', 'accountname', 'accountName']) ?? `Stake-Sync ${name}`.slice(0, 60),
      bankName: pick(json, ['bankname', 'bankName']) ?? 'Rubies MFB',
    };
  }

  /**
   * Confirms a callback with Rubies. Returns what Rubies says about the payment, or null if it
   * doesn't recognise it. Where the confirmation repeats the amount or account, those win.
   */
  async confirm(cb: RubiesCallback) {
    if (!cb.paymentreference) return null;
    let json: Json;
    try {
      json = await this.call('confirmcallbacktransaction', { paymentreference: cb.paymentreference });
    } catch (e) {
      if (e instanceof AppError && e.code === 'bank_refused') return null;
      throw e;
    }
    return {
      amount: pick(json, ['amount', 'transactionamount']) ?? cb.amount ?? null,
      account: pick(json, ['craccount', 'virtualaccount', 'accountnumber']) ?? cb.craccount ?? null,
      sessionId: pick(json, ['sessionid', 'sessionId']) ?? cb.sessionid ?? null,
    };
  }

  /** NIP bank list, cached for a day. */
  async bankList() {
    if (this.banks && Date.now() - this.banks.at < 86_400_000) return this.banks.list;
    const json = await this.call('banklist', { request: 'banklist' });
    const raw = (json.banklist ?? (json.data as Json | undefined)?.banklist) as { bankname?: string; bankcode?: string }[] | undefined;
    const list = (Array.isArray(raw) ? raw : [])
      .filter((b) => b.bankcode && b.bankname)
      .map((b) => ({ code: String(b.bankcode), name: String(b.bankname).replace(/\s+/g, ' ').trim() }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (list.length) this.banks = { at: Date.now(), list };
    return list;
  }

  /** The name on a Nigerian bank account, or null if the bank couldn't find it. */
  async nameEnquiry(accountNumber: string, bankCode: string) {
    try {
      const json = await this.call('nameenquiry', { accountnumber: accountNumber, bankcode: bankCode });
      return pick(json, ['accountname', 'accountName', 'account_name', 'name']);
    } catch (e) {
      if (e instanceof AppError && e.code === 'bank_refused') return null;
      throw e;
    }
  }
}
