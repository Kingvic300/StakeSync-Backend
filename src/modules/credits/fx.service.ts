import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { LogsService } from '../../core/logs/logs.service.js';
import { SettingsService } from '../../core/settings.service.js';

/**
 * The market USD/NGN rate, used to keep the admin's naira rates honest. If the buy rate falls more
 * than FX_MARGIN below market, people could buy dollars (credits, then USDC) cheaply through us; if
 * the payout rate rises more than FX_MARGIN above market, we'd pay out more naira than a credit is
 * worth. Either way the naira side pauses until an admin updates the rates.
 *
 * Source: open.er-api.com (free, no key, updated daily). The last good reading is kept in settings,
 * so a restart or a short outage doesn't pause anything; after FX_MAX_AGE_MS without a fresh one,
 * naira buying and withdrawals pause until the feed is back.
 */
export const FX_URL = 'https://open.er-api.com/v6/latest/USD';
export const FX_MARGIN = 0.03;
export const FX_MAX_AGE_MS = 24 * 3600_000;
const FX_KEY = 'fx_usd_ngn';
/** When the stored reading is stale, try the feed at most this often from a request. */
const RETRY_MS = 5 * 60_000;

export interface FxReading {
  /** Naira per US dollar. */
  rate: number;
  fetchedAt: string;
  /** When the source last updated it, if it says. */
  sourceUpdatedAt: string | null;
}

export type FxProblem = 'feed_stale' | 'below_market' | 'above_market';

/** Fresh enough to trust: fetched within FX_MAX_AGE_MS. */
export const fresh = (r: FxReading | null | undefined, now = Date.now()): r is FxReading =>
  !!r && Number.isFinite(r.rate) && r.rate > 0 && now - new Date(r.fetchedAt).getTime() <= FX_MAX_AGE_MS;

/** `market` scaled by `factor`, in kobo precision, without floating-point noise (1500 × 0.97 = 1455, not 1455.0000000000002). */
const scaled = (market: number, factor: number) => Number((market * factor).toFixed(6));

/** A buy rate (naira per credit) is too cheap when it's more than FX_MARGIN under market. */
export function buyRateProblem(buy: number, market: number | null): FxProblem | null {
  if (market === null) return 'feed_stale';
  return buy < scaled(market, 1 - FX_MARGIN) ? 'below_market' : null;
}

/** A payout rate (naira per credit) is too generous when it's more than FX_MARGIN over market. */
export function sellRateProblem(sell: number, market: number | null): FxProblem | null {
  if (market === null) return 'feed_stale';
  return sell > scaled(market, 1 + FX_MARGIN) ? 'above_market' : null;
}

/**
 * Naira per credit for money that already arrived by bank transfer. It can't be refused, so if the
 * buy rate has fallen behind the market, the market floor (market less FX_MARGIN) is used instead.
 */
export function arrivalPrice(buy: number, market: number | null) {
  const floor = market ? Math.ceil(scaled(market, 1 - FX_MARGIN) * 100) / 100 : 0;
  return Math.max(buy, floor);
}

@Injectable()
export class FxService {
  private readonly log = new Logger('FX');
  private lastTry = 0;
  /** One admin alert per problem per day. */
  private alerted = new Set<string>();

  constructor(
    private readonly settings: SettingsService,
    @Optional() private readonly logs?: LogsService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async refresh() {
    if (process.env.SCHEDULED_JOBS === 'false') return;
    await this.fetch().catch((e: unknown) => this.log.warn(`USD/NGN feed: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** Reads the feed and stores the reading. Throws if the feed is down or answers nonsense. */
  async fetch(): Promise<FxReading> {
    this.lastTry = Date.now();
    const res = await fetch(process.env.FX_RATE_URL || FX_URL, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { result?: string; rates?: Record<string, number>; time_last_update_unix?: number };
    const rate = body.rates?.NGN;
    if (body.result !== 'success' || typeof rate !== 'number' || !Number.isFinite(rate) || rate < 100 || rate > 100_000) {
      throw new Error('no usable NGN rate in the answer');
    }
    const reading: FxReading = {
      rate,
      fetchedAt: new Date().toISOString(),
      sourceUpdatedAt: body.time_last_update_unix ? new Date(body.time_last_update_unix * 1000).toISOString() : null,
    };
    await this.settings.set(FX_KEY, reading);
    return reading;
  }

  /** The last stored reading, fresh or not. */
  async last() {
    return (await this.settings.get<FxReading | null | undefined>(FX_KEY)) ?? null;
  }

  /** Naira per dollar if a fresh reading exists, else null. Tries the feed if the stored one is stale. */
  async market(): Promise<number | null> {
    let r = await this.last();
    if (!fresh(r) && Date.now() - this.lastTry > RETRY_MS) r = await this.fetch().catch(() => r);
    return fresh(r) ? r.rate : null;
  }

  /** Tells admins (security log, shown in admin) once a day that naira buying or payouts paused. */
  alert(what: 'buy' | 'sell', problem: FxProblem, rate: number, market: number | null) {
    const key = `${what}:${problem}:${new Date().toISOString().slice(0, 10)}`;
    if (this.alerted.has(key)) return;
    this.alerted.add(key);
    const side = what === 'buy' ? 'Naira buying' : 'Naira withdrawals';
    const why =
      problem === 'feed_stale'
        ? 'the USD/NGN feed has had no fresh rate for over 24 hours'
        : `the ${what === 'buy' ? 'buy' : 'payout'} rate ₦${rate} is more than ${FX_MARGIN * 100}% ${problem === 'below_market' ? 'below' : 'above'} the market rate ₦${market}`;
    this.logs?.security('fx_rate_guard', `${side} paused: ${why}. Update the rates in Withdrawals → Settings.`, {}, { what, problem, rate, market }, 'error');
    this.log.warn(`${side} paused: ${why}`);
  }
}
