import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import { safeEqual } from '../../common/crypto.js';
import { AppError, unavailable } from '../../common/errors.js';
import { fetchJson, ProviderUnavailable } from '../../common/http.js';

interface PaystackResponse<T> {
  status: boolean;
  message: string;
  data: T;
}

/**
 * Paystack: cards and bank transfers in NGN, GHS, KES and ZAR, and bank payouts. No monthly fee and
 * a free test mode; you pay per successful transaction. Card details go to Paystack's own checkout,
 * never to our servers (PCI).
 */
@Injectable()
export class PaystackService {
  private readonly key?: string;

  constructor(config: ConfigService) {
    this.key = config.get('paystack.secretKey');
  }

  get enabled() {
    return Boolean(this.key);
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown) {
    if (!this.key) throw unavailable('Paying in local currency isn’t available yet. You can top up from a Solana wallet instead.');
    try {
      const res = await fetchJson<PaystackResponse<T>>(`https://api.paystack.co${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        provider: 'paystack',
      });
      if (!res.status) throw new AppError('payment_failed', res.message);
      return res.data;
    } catch (e) {
      if (e instanceof AppError) throw e;
      if (e instanceof ProviderUnavailable) throw unavailable('Our payment partner isn’t responding. Nothing was charged. Please try again shortly.');
      throw new AppError('payment_failed', 'The payment partner declined this request. Check the details and try again.');
    }
  }

  /** Paystack signs webhooks with HMAC-SHA512 of the raw body (PRD §30). */
  verifyWebhook(raw: Buffer | undefined, signature: string | undefined) {
    if (!this.key || !raw || !signature) return false;
    return safeEqual(createHmac('sha512', this.key).update(raw).digest('hex'), signature);
  }

  initialize(input: { email: string; amountMinor: bigint; currency: string; reference: string; channels: string[]; callbackUrl: string; metadata: Record<string, unknown> }) {
    return this.call<{ authorization_url: string; access_code: string; reference: string }>('POST', '/transaction/initialize', {
      email: input.email,
      amount: input.amountMinor.toString(),
      currency: input.currency,
      reference: input.reference,
      channels: input.channels,
      callback_url: input.callbackUrl,
      metadata: input.metadata,
    });
  }

  verify(reference: string) {
    return this.call<{ status: string; amount: number; currency: string; reference: string; paid_at: string }>('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
  }

  banks(country: string, currency: string) {
    return this.call<{ name: string; code: string; active: boolean; type: string }[]>('GET', `/bank?${new URLSearchParams({ country, currency, perPage: '200' })}`);
  }

  resolveAccount(accountNumber: string, bankCode: string) {
    return this.call<{ account_name: string; account_number: string }>('GET', `/bank/resolve?${new URLSearchParams({ account_number: accountNumber, bank_code: bankCode })}`);
  }

  createRecipient(input: { name: string; accountNumber: string; bankCode: string; currency: string }) {
    return this.call<{ recipient_code: string }>('POST', '/transferrecipient', {
      type: input.currency === 'NGN' ? 'nuban' : input.currency === 'GHS' ? 'ghipss' : input.currency === 'ZAR' ? 'basa' : 'mobile_money',
      name: input.name,
      account_number: input.accountNumber,
      bank_code: input.bankCode,
      currency: input.currency,
    });
  }

  transfer(input: { amountMinor: bigint; recipient: string; reference: string; reason: string }) {
    return this.call<{ transfer_code: string; status: string }>('POST', '/transfer', {
      source: 'balance',
      amount: input.amountMinor.toString(),
      recipient: input.recipient,
      reference: input.reference,
      reason: input.reason,
    });
  }
}
