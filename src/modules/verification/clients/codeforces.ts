import { fetchJson, ProviderAuthError, ProviderUnavailable } from '../../../common/http.js';

// Codeforces' official API is free and needs no key for public data. It allows about one call
// every two seconds, so calls are queued.
let chain: Promise<unknown> = Promise.resolve();
const gap = () => new Promise((r) => setTimeout(r, 2100));

function call<T>(method: string, params: Record<string, string>) {
  const run = async () => {
    const url = `https://codeforces.com/api/${method}?${new URLSearchParams(params)}`;
    const res = await fetchJson<{ status: 'OK' | 'FAILED'; result?: T; comment?: string }>(url, { provider: 'codeforces' }).catch((e: unknown) => {
      // Codeforces answers "handle not found" with HTTP 400, not a FAILED body.
      if (e instanceof Error && e.message.includes('not found')) return { status: 'FAILED' as const, comment: 'not found' };
      throw e;
    });
    if (res.status !== 'OK') {
      if (res.comment?.includes('not found')) return null;
      throw new ProviderUnavailable('codeforces', res.comment ?? 'failed');
    }
    return res.result ?? null;
  };
  const next = chain.then(run, run);
  chain = next.then(gap, gap);
  return next as Promise<T | null>;
}

export interface CodeforcesUser {
  handle: string;
  firstName?: string;
  lastName?: string;
  organization?: string;
  registrationTimeSeconds: number;
}

export async function codeforcesUser(handle: string) {
  const r = await call<CodeforcesUser[]>('user.info', { handles: handle });
  return r?.[0] ?? null;
}

export interface CodeforcesSubmission {
  id: number;
  creationTimeSeconds: number;
  verdict?: string;
  problem: { contestId?: number; index: string; name: string; rating?: number };
}

/**
 * Most recent submissions first. A handle that no longer exists (renamed or deleted) needs a
 * reconnect, so it's reported like rejected credentials rather than as an outage.
 */
export async function codeforcesSubmissions(handle: string, count = 200) {
  const r = await call<CodeforcesSubmission[]>('user.status', { handle, from: '1', count: String(count) });
  if (r === null) throw new ProviderAuthError('codeforces');
  return r;
}

export const problemKey = (p: CodeforcesSubmission['problem']) => `${p.contestId ?? 'x'}${p.index}`;
