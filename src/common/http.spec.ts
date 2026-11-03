import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchJson, ProviderAuthError, ProviderUnavailable } from './http.js';

function reply(status: number, body = '', headers: Record<string, string> = {}) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status, headers })));
}

describe('fetchJson error classification', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('treats a 401 as rejected credentials', async () => {
    reply(401, '{"message":"Bad credentials"}');
    await expect(fetchJson('https://api.github.com/user', { provider: 'github' })).rejects.toMatchObject({ provider: 'github', status: 401 });
  });

  it('treats a 403 secondary rate limit as a wait, not a reconnect', async () => {
    reply(403, '{"message":"You have exceeded a secondary rate limit."}', { 'x-ratelimit-remaining': '4000' });
    await expect(fetchJson('https://api.github.com/repos/a/b/commits', { provider: 'github' })).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it('treats a 403 with retry-after as a wait', async () => {
    reply(403, '{}', { 'retry-after': '60' });
    await expect(fetchJson('https://api.github.com/repos/a/b/commits', { provider: 'github' })).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it('keeps the status on other 403s so callers can skip one forbidden resource', async () => {
    reply(403, '{"message":"Resource protected by organization SAML enforcement."}');
    const err = await fetchJson('https://api.github.com/repos/org/private/commits', { provider: 'github' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderAuthError);
    expect((err as ProviderAuthError).status).toBe(403);
  });
});
