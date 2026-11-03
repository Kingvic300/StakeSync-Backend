/**
 * Outbound HTTP for provider integrations. Failures are classified so the verification engine can
 * tell "the provider is down" (never the user's fault) from "the provider answered".
 */
export class ProviderUnavailable extends Error {
  constructor(
    public readonly provider: string,
    reason: string,
  ) {
    super(`${provider} unavailable: ${reason}`);
  }
}

/** The provider answered but rejected our credentials: the user must reconnect. */
export class ProviderAuthError extends Error {
  constructor(
    public readonly provider: string,
    /** HTTP status when it came from a response: 403 can mean one resource is off-limits, not a bad token */
    public readonly status?: number,
  ) {
    super(`${provider} rejected the stored credentials`);
  }
}

export interface FetchOpts extends RequestInit {
  timeoutMs?: number;
  provider?: string;
}

export async function fetchJson<T>(url: string, opts: FetchOpts = {}): Promise<T> {
  return (await request(url, opts)).json() as Promise<T>;
}

/** Same classification as fetchJson, for feeds and line-delimited JSON. */
export async function fetchText(url: string, opts: FetchOpts = {}): Promise<string> {
  return (await request(url, opts)).text();
}

async function request(url: string, opts: FetchOpts): Promise<Response> {
  const provider = opts.provider ?? new URL(url).host;
  let res: Response;
  try {
    res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
  } catch (e) {
    throw new ProviderUnavailable(provider, e instanceof Error ? e.message : 'network error');
  }
  if (res.status === 401 || res.status === 403) {
    // GitHub uses 403 for its primary and secondary rate limits too: those are waits, not bad credentials.
    if (res.status === 403) {
      const body = await res.text().catch(() => '');
      if (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after') || /rate limit/i.test(body)) {
        throw new ProviderUnavailable(provider, 'rate limited');
      }
    }
    throw new ProviderAuthError(provider, res.status);
  }
  if (res.status === 429 || res.status >= 500) throw new ProviderUnavailable(provider, `HTTP ${res.status}`);
  if (!res.ok) throw new Error(`${provider} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}
