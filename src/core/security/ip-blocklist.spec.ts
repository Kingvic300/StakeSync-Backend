import type { Request, Response } from 'express';
import { IpBlocklistService, blockKey, isInternal } from './ip-blocklist.service.js';

function setup(allowlist: string[] = []) {
  const repo = { upsert: vi.fn(), find: vi.fn(async () => []), increment: vi.fn(), delete: vi.fn(), update: vi.fn(), findOneBy: vi.fn(async (): Promise<{ locked: boolean } | null> => null) };
  const logs = { security: vi.fn() };
  const audit = { log: vi.fn() };
  const config = { get: (k: string) => (k === 'security.ipAllowlist' ? allowlist : k === 'security.probeBlockDays' ? 30 : undefined) };
  return { svc: new IpBlocklistService(repo as never, logs as never, audit as never, config as never), repo, logs };
}

function request(svc: IpBlocklistService, ip: string, url = '/api/challenges', headers: Record<string, string> = {}) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();
  svc.middleware()({ ip, headers, method: 'GET', originalUrl: url } as unknown as Request, res as unknown as Response, next);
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
  it.each([
    ['/.env', {}, 'Probed /.env'],
    ['/.git/HEAD', {}, 'Probed /.git/HEAD'],
    ['/home/admin/.aws/credentials', {}, 'Probed /home/admin/.aws/credentials'],
    ['/phpinfo.php?x=1', {}, 'Probed /phpinfo.php'],
    ['/api/challenges', { 'user-agent': 'sqlmap/1.7' }, 'Vulnerability scanner (sqlmap/1.7)'],
  ])('refuses %s at the door on the very first request and blocks the address', async (url, headers, reason) => {
    const { svc, repo } = setup();
    const first = request(svc, '102.89.40.1', url, headers as Record<string, string>);
    expect(first.next).not.toHaveBeenCalled();
    expect(first.res.status).toHaveBeenCalledWith(404);
    await vi.waitFor(() => expect(repo.upsert).toHaveBeenCalledWith(expect.objectContaining({ ip: '102.89.40.1', reason, source: 'auto' }), ['ip']));
    // Blocked from then on, even for normal paths.
    expect(request(svc, '102.89.40.1').res.status).toHaveBeenCalledWith(403);
  });

  it('lets normal requests through the door untouched', () => {
    const { svc, logs } = setup();
    expect(request(svc, '102.89.40.1', '/api/challenges?q=env', { 'user-agent': 'Mozilla/5.0' }).next).toHaveBeenCalledOnce();
    expect(logs.security).not.toHaveBeenCalled();
  });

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

  it('a locked address stays blocked for good and refuses unblock and re-block', async () => {
    const { svc, repo } = setup();
    await svc.autoBlock('8.8.8.8', 'Scanner');
    repo.findOneBy.mockResolvedValue({ locked: false });
    await svc.lock('admin', '8.8.8.8', 'Repeat offender');
    expect(repo.update).toHaveBeenCalledWith({ ip: '8.8.8.8' }, { locked: true, lockedById: 'admin', expiresAt: null });
    repo.findOneBy.mockResolvedValue({ locked: true });
    await expect(svc.unblock('admin', '8.8.8.8', 'Blocked by mistake')).rejects.toMatchObject({ response: expect.objectContaining({ code: 'ip_locked' }) });
    await expect(svc.block('admin', '8.8.8.8', 'Shorter block', 1)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'ip_locked' }) });
    expect(repo.delete).not.toHaveBeenCalled();
    expect(request(svc, '8.8.8.8').res.status).toHaveBeenCalledWith(403);
    await svc.unlock('super', '8.8.8.8', 'Reviewed');
    expect(repo.update).toHaveBeenLastCalledWith({ ip: '8.8.8.8' }, { locked: false, lockedById: null });
  });

  it('logs refused requests at most once per address in a while', async () => {
    const { svc, logs } = setup();
    await svc.autoBlock('8.8.4.4', 'Scanner');
    for (let i = 0; i < 5; i++) request(svc, '8.8.4.4');
    expect(logs.security.mock.calls.filter((c) => c[0] === 'blocked_request')).toHaveLength(1);
  });
});

describe('blockKey', () => {
  it.each([
    ['1.2.3.4', '1.2.3.4'],
    ['::ffff:1.2.3.4', '1.2.3.4'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002::5', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
  ])('%s is %s', (ip, key) => {
    expect(blockKey(ip)).toBe(key);
  });
});

describe('blocks that cannot be walked around', () => {
  it('an address blocked in one spelling is blocked in the other', async () => {
    const { svc } = setup();
    await svc.block('admin', '8.8.8.8', 'Abuse');
    expect(request(svc, '::ffff:8.8.8.8').res.status).toHaveBeenCalledWith(403);
  });

  it('blocking one IPv6 address blocks its whole /64, and no other range', async () => {
    const { svc } = setup();
    await svc.autoBlock('2a01:4f8:1:2:aaaa::1', 'Scanner');
    expect(request(svc, '2a01:4f8:1:2:bbbb::9').res.status).toHaveBeenCalledWith(403);
    expect(request(svc, '2a01:4f8:1:3::1').next).toHaveBeenCalled();
  });

  it('does not treat ordinary words in a path as a probe', () => {
    const { svc, logs } = setup();
    expect(request(svc, '102.89.40.1', '/console').next).toHaveBeenCalled();
    expect(request(svc, '102.89.40.1', '/api/pma').next).toHaveBeenCalled();
    expect(logs.security).not.toHaveBeenCalled();
  });
});
