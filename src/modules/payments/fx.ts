// US dollar exchange rates, used to state the minimum deposit in someone's own currency. The payment
// partner quotes the real rate at checkout; this is only for the minimum. Cached for an hour.

const SOURCE = 'https://open.er-api.com/v6/latest/USD';
const TTL_MS = 60 * 60_000;

let cache: { at: number; rates: Record<string, number> } | null = null;

/** Units of `fiat` per US dollar, or null when the rate isn't available. */
export async function usdRate(fiat: string, fetcher: typeof fetch = fetch): Promise<number | null> {
  const code = fiat.toUpperCase();
  if (code === 'USD') return 1;
  if (!cache || Date.now() - cache.at > TTL_MS) {
    try {
      const res = await fetcher(SOURCE, { signal: AbortSignal.timeout(5000) });
      const body = (await res.json()) as { result?: string; rates?: Record<string, number> };
      if (res.ok && body.result === 'success' && body.rates) cache = { at: Date.now(), rates: body.rates };
    } catch {
      // keep the last rates we had, if any
    }
  }
  const rate = cache?.rates[code];
  return typeof rate === 'number' && rate > 0 ? rate : null;
}

/** The smallest deposit, in whole units of `fiat`, worth at least `usd` dollars. */
export const minimumIn = (usd: number, rate: number) => Math.ceil(usd * rate);
