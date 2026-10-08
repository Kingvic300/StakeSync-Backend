import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { unavailable, errMsg } from '../../common/errors.js';
import { fetchJson } from '../../common/http.js';

export const CURRENCIES = {
  NGN: { name: 'Nigerian naira', symbol: '₦', country: 'nigeria' },
  GHS: { name: 'Ghanaian cedi', symbol: 'GH₵', country: 'ghana' },
  KES: { name: 'Kenyan shilling', symbol: 'KSh', country: 'kenya' },
  ZAR: { name: 'South African rand', symbol: 'R', country: 'south africa' },
  USD: { name: 'US dollar', symbol: '$', country: 'nigeria' },
} as const;
export type Currency = keyof typeof CURRENCIES;

/** Exchange rates from open.er-api.com (free, no key, updated daily). USDC is treated as 1 USD. */
@Injectable()
export class FxService {
  private readonly log = new Logger('Fx');
  private cache?: { at: number; rates: Record<string, number> };
  readonly feeRate: number;

  constructor(config: ConfigService) {
    this.feeRate = config.get<number>('paystack.feeRate') ?? 0.015;
  }

  async rate(currency: Currency) {
    if (currency === 'USD') return 1;
    if (!this.cache || Date.now() - this.cache.at > 10 * 60_000) {
      try {
        const res = await fetchJson<{ result: string; rates: Record<string, number> }>('https://open.er-api.com/v6/latest/USD', { provider: 'fx' });
        if (res.result !== 'success') throw new Error('fx failed');
        this.cache = { at: Date.now(), rates: res.rates };
      } catch (e) {
        this.log.warn(`FX refresh failed: ${errMsg(e)}`);
        if (!this.cache) throw unavailable('We can’t get exchange rates right now. Try again in a few minutes.');
      }
    }
    const r = this.cache!.rates[currency];
    if (!r) throw unavailable();
    return r;
  }

  /** What arrives as USDC for a local-currency payment, after the shown fee. */
  async quoteDeposit(currency: Currency, localAmount: number) {
    const rate = await this.rate(currency);
    const gross = localAmount / rate;
    const fee = gross * this.feeRate;
    return { currency, rate, localAmount, feeUsd: round(fee), usdc: round(gross - fee) };
  }

  /** What reaches the bank for a USDC cash-out, after the shown fee. */
  async quoteWithdrawal(currency: Currency, usdc: number) {
    const rate = await this.rate(currency);
    const fee = usdc * this.feeRate;
    return { currency, rate, usdc, feeUsd: round(fee), localAmount: Math.floor((usdc - fee) * rate * 100) / 100 };
  }
}

const round = (n: number) => Math.floor(n * 1_000_000) / 1_000_000;
