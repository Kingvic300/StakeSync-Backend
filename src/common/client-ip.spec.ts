import type { Request } from 'express';
import { clientIp } from './client-ip.js';

const run = (header: string | undefined, headers: Record<string, string>, ip = '10.0.0.1') => {
  const req = { headers, ip } as unknown as Request;
  clientIp(header)(req, {} as never, () => undefined);
  return req.ip;
};

describe('client IP', () => {
  it('uses the visitor address Cloudflare passes on', () => {
    expect(run('CF-Connecting-IP', { 'cf-connecting-ip': '102.89.4.7' })).toBe('102.89.4.7');
    expect(run('cf-connecting-ip', { 'cf-connecting-ip': '2c0f:2a80::1' })).toBe('2c0f:2a80::1');
  });

  it('changes nothing when the setting is off or the header is missing', () => {
    expect(run(undefined, { 'cf-connecting-ip': '102.89.4.7' })).toBe('10.0.0.1');
    expect(run('cf-connecting-ip', {})).toBe('10.0.0.1');
  });

  it('ignores values that aren’t addresses', () => {
    expect(run('cf-connecting-ip', { 'cf-connecting-ip': '<script>' })).toBe('10.0.0.1');
  });
});
