import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import type { LogsService } from './logs.service.js';
import { securityMonitor } from './security-monitor.js';

function run(req: Partial<Request> & { headers?: Record<string, string> }, opts: { trustProxy?: number; userId?: string } = {}) {
  const logs = { security: vi.fn() };
  const events = { emit: vi.fn() };
  const res = new EventEmitter() as unknown as Response;
  const r = { method: 'GET', originalUrl: '/api/challenges', url: '/api/challenges', headers: { host: 'api.usestakesync.xyz', ...req.headers }, query: {}, body: undefined, ...req } as unknown as Request;
  const next = vi.fn();
  securityMonitor(logs as unknown as LogsService, { origins: ['https://usestakesync.xyz'], apiUrl: 'https://api.usestakesync.xyz', trustProxy: opts.trustProxy ?? 0, events: events as never })(r, res, next);
  if (opts.userId) (r as Request & { user?: { id: string } }).user = { id: opts.userId };
  (res as unknown as EventEmitter).emit('finish');
  return { events: logs.security.mock.calls.map((c) => c[0] as string), next, flagged: events.emit.mock.calls };
}

describe('securityMonitor', () => {
  it('lets a normal app request through without a word', () => {
    const r = run({ headers: { origin: 'https://usestakesync.xyz', 'user-agent': 'Mozilla/5.0' } });
    expect(r.events).toEqual([]);
    expect(r.next).toHaveBeenCalledOnce();
  });

  it.each([
    ['method override header', { headers: { 'x-http-method-override': 'DELETE' } }, 'header_tampering'],
    ['URL rewrite header', { headers: { 'x-original-url': '/api/admin' } }, 'header_tampering'],
    ['a spoofed client IP with no proxy in front', { headers: { 'x-forwarded-for': '1.2.3.4' } }, 'ip_spoofing'],
    ['a foreign Host', { headers: { host: 'evil.example' } }, 'host_header_mismatch'],
    ['a foreign Origin', { headers: { origin: 'https://evil.example' } }, 'bad_origin'],
    ['a malformed request id', { headers: { 'x-request-id': '<script>' } }, 'bad_request_id'],
    ['a scanner', { headers: { 'user-agent': 'sqlmap/1.7' } }, 'scanner'],
    ['a dotfile probe', { originalUrl: '/.env' }, 'probe'],
    ['path traversal', { originalUrl: '/api/files/..%2f..%2fetc/passwd' }, 'attack_pattern'],
    ['SQL injection', { originalUrl: "/api/users/search?q=' OR '1'='1" }, 'attack_pattern'],
    ['prototype pollution', { body: JSON.parse('{"__proto__":{"admin":true}}') }, 'prototype_pollution'],
    ['an unknown method', { method: 'TRACE' }, 'bad_method'],
  ])('records %s', (_, req, event) => {
    expect(run(req as never).events).toContain(event);
  });

  it('trusts X-Forwarded-For when a proxy is configured', () => {
    expect(run({ headers: { 'x-forwarded-for': '1.2.3.4' } }, { trustProxy: 1 }).events).not.toContain('ip_spoofing');
  });

  it('flags the signed-in account that sent an attack, and nobody when signed out', () => {
    expect(run({ originalUrl: '/api/x?q=union select password from users' }, { userId: 'u1' }).flagged).toEqual([
      ['account.tampering', expect.objectContaining({ userId: 'u1', event: 'attack_pattern' })],
    ]);
    expect(run({ originalUrl: '/api/x?q=union select password from users' }).flagged).toEqual([]);
  });

  it('blocks the address behind a probe or a scanner', () => {
    const logs = { security: vi.fn() };
    const blocklist = { autoBlock: vi.fn(async () => true) };
    const r = { method: 'GET', ip: '102.89.40.1', originalUrl: '/.env', url: '/.env', headers: { host: 'api.usestakesync.xyz', 'user-agent': 'curl/8' }, query: {} } as unknown as Request;
    securityMonitor(logs as unknown as LogsService, { origins: [], apiUrl: 'https://api.usestakesync.xyz', trustProxy: 1, blocklist })(r, new EventEmitter() as unknown as Response, vi.fn());
    expect(blocklist.autoBlock).toHaveBeenCalledWith('102.89.40.1', 'Probed /.env');
  });

  it('never breaks a request, even on a broken URL', () => {
    const r = run({ originalUrl: '/api/%E0%A4%A' });
    expect(r.events).toContain('malformed_url');
    expect(r.next).toHaveBeenCalledOnce();
  });
});
