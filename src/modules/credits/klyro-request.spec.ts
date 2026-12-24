import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKlyroPaymentRequest, getKlyroPaymentRequest } from './klyro.js';

const answer = (body: unknown) => vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status: 200 }));

describe('Klyro payment requests', () => {
  beforeEach(() => vi.stubEnv('KLYRO_API_KEY', 'test'));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('keeps our reference out of the memo the payer reads', async () => {
    const fetch = answer({ id: 'pr_1' });
    vi.stubGlobal('fetch', fetch);
    await createKlyroPaymentRequest({ to: 'G', amount: '20', reference: 'ref-1', memo: '200 Stake-Sync credits', expiresInSecs: 1800 });
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body).toMatchObject({ memo: '200 Stake-Sync credits', metadata: { reference: 'ref-1' }, idempotencyKey: 'ref-1', feePaidBy: 'merchant' });
  });

  it('reads the reference from metadata, or from the memo of an older request', async () => {
    vi.stubGlobal('fetch', answer({ id: 'pr_1', memo: '200 Stake-Sync credits', metadata: { reference: 'ref-1' } }));
    expect((await getKlyroPaymentRequest('pr_1')).reference).toBe('ref-1');
    vi.stubGlobal('fetch', answer({ id: 'pr_0', memo: 'ref-0', metadata: null }));
    expect((await getKlyroPaymentRequest('pr_0')).reference).toBe('ref-0');
  });
});
