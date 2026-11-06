import { ConfigService } from '@nestjs/config';
import type { Repository } from 'typeorm';
import { ProviderAuthError } from '../../common/http.js';
import type { CryptoService } from '../../core/crypto.service.js';
import type { ConnectedAccount } from '../users/entities/user.entities.js';
import { OAuthService } from './oauth.service.js';

// "Encryption" that just tags the text, so the stored values are easy to read in assertions.
const crypto = { seal: (s: string) => `sealed:${s}`, openText: (s: string) => s.replace(/^sealed:/, '') } as unknown as CryptoService;

function setup(row: Partial<ConnectedAccount>) {
  const db = { ...row } as ConnectedAccount;
  const connections = {
    findOneByOrFail: vi.fn(async () => ({ ...db })),
    findOneBy: vi.fn(async () => ({ ...db })),
    update: vi.fn(async (_: unknown, patch: Partial<ConnectedAccount>) => Object.assign(db, patch)),
  } as unknown as Repository<ConnectedAccount>;
  const config = new ConfigService({ appUrl: 'https://app.test', oauth: { github: { clientId: 'id', clientSecret: 'secret' } } });
  return { svc: new OAuthService(config, connections, crypto), db, connections };
}

const github = (expiresInMs: number): Partial<ConnectedAccount> => ({
  id: 'conn-1',
  provider: 'github',
  accessToken: 'sealed:old-access',
  refreshToken: 'sealed:old-refresh',
  tokenExpiresAt: new Date(Date.now() + expiresInMs),
  status: 'needs_reconnect',
});

function mockTokenEndpoint(body: Record<string, unknown>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
}

describe('OAuthService.tokenFor', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses a token that is not close to expiry as-is', async () => {
    const fetch = mockTokenEndpoint({});
    const { svc } = setup(github(60 * 60_000));
    await expect(svc.tokenFor({ ...github(60 * 60_000) } as ConnectedAccount)).resolves.toBe('old-access');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refreshes an expired GitHub token, saves the new pair and clears needs_reconnect', async () => {
    mockTokenEndpoint({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 28800 });
    const { svc, db } = setup(github(-60_000));
    await expect(svc.tokenFor({ ...db })).resolves.toBe('new-access');
    expect(db.accessToken).toBe('sealed:new-access');
    expect(db.refreshToken).toBe('sealed:new-refresh');
    expect(db.status).toBe('active');
    expect(db.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 7 * 60 * 60_000);
  });

  it('runs one refresh for concurrent callers, since GitHub refresh tokens work only once', async () => {
    const fetch = mockTokenEndpoint({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 28800 });
    const { svc, db } = setup(github(-60_000));
    const tokens = await Promise.all([svc.tokenFor({ ...db }), svc.tokenFor({ ...db }), svc.tokenFor({ ...db })]);
    expect(tokens).toEqual(['new-access', 'new-access', 'new-access']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('asks for a reconnect when GitHub refuses the refresh token (200 with an error field)', async () => {
    mockTokenEndpoint({ error: 'bad_refresh_token' });
    const { svc, db } = setup(github(-60_000));
    await expect(svc.tokenFor({ ...db })).rejects.toBeInstanceOf(ProviderAuthError);
  });

  it('leaves tokens without an expiry alone (classic OAuth app tokens never expire)', async () => {
    const fetch = mockTokenEndpoint({});
    const { svc } = setup({});
    const conn = { id: 'c', provider: 'github', accessToken: 'sealed:forever', refreshToken: null, tokenExpiresAt: null } as ConnectedAccount;
    await expect(svc.tokenFor(conn)).resolves.toBe('forever');
    expect(fetch).not.toHaveBeenCalled();
  });
});
