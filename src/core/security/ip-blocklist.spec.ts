import type { Request, Response } from 'express';
import { IpBlocklistService, isInternal } from './ip-blocklist.service.js';

function setup(allowlist: string[] = []) {
  const repo = { upsert: vi.fn(), find: vi.fn(async () => []), increment: vi.fn(), delete: vi.fn() };
  const logs = { security: vi.fn() };
  const audit = { log: vi.fn() };
  const config = { get: (k: string) => (k === 'security.ipAllowlist' ? allowlist : k === 'security.probeBlockDays' ? 30 : undefined) };
  return { svc: new IpBlocklistService(repo as never, logs as never, audit as never, config as never), repo, logs };
}

function request(svc: IpBlocklistService, ip: string) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();
  svc.middleware()({ ip, headers: {}, method: 'GET', originalUrl: '/api/challenges' } as unknown as Request, res as unknown as Response, next);
  return { res, next };
}

describe('isInternal', () => {
  it.each(['127.0.0.1', '10.4.2.1', '172.16.0.5', '172.31.255.1', '192.168.1.9', '169.254.1.1', '100.64.0.1', '::1', 'fd12::1', 'fe80::1', '::ffff:10.0.0.1', 'not-an-ip'])('%s is internal', (ip) => {
    expect(isInternal(ip)).toBe(true);
  });
  it.each(['8.8.8.8', '172.32.0.1', '102.89.40.1', '2001:4860:4860::8888'])('%s is public', (ip) => {
    expect(isInternal(ip)).toBe(false);
  });
});

describe('IpBlocklistService', () => {
  it('blocks a public address that probed for secrets, and refuses its next request', async () => {
    const { svc, repo, logs } = setup();
    expect(await svc.autoBlock('102.89.40.1', 'Probed /.env')).toBe(true);
    expect(repo.upsert).toHaveBeenCalledWith(expect.objectContaining({ ip: '102.89.40.1', source: 'auto', expiresAt: expect.any(Date) }), ['ip']);
    expect(logs.security).toHaveBeenCalledWith('ip_blocked', expect.any(String), { ip: '102.89.40.1' }, expect.anything(), 'error');
    const { res, next } = request(svc, '102.89.40.1');
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'blocked' }));
  });

  it('never blocks internal or allowlisted addresses, so a proxy mix-up cannot lock everyone out', async () => {
    const { svc, repo } = setup(['41.58.']);
    expect(await svc.autoBlock('10.0.0.7', 'Probed /.env')).toBe(false);
    expect(await svc.autoBlock('41.58.1.2', 'Probed /.git')).toBe(false);
    expect(await svc.autoBlock(undefined, 'Probed /.env')).toBe(false);
    expect(repo.upsert).not.toHaveBeenCalled();
    expect(request(svc, '10.0.0.7').next).toHaveBeenCalled();
  });

  it('lets everyone else through, and an unblocked address back in', async () => {
    const { svc } = setup();
    expect(request(svc, '8.8.8.8').next).toHaveBeenCalled();
    await svc.autoBlock('8.8.8.8', 'Scanner');
    await svc.unblock('admin', '8.8.8.8', 'Our uptime checker');
    expect(request(svc, '8.8.8.8').next).toHaveBeenCalled();
  });

  it('logs refused requests at most once per address in a while', async () => {
    const { svc, logs } = setup();
    await svc.autoBlock('8.8.4.4', 'Scanner');
    for (let i = 0; i < 5; i++) request(svc, '8.8.4.4');
    expect(logs.security.mock.calls.filter((c) => c[0] === 'blocked_request')).toHaveLength(1);
  });
});
