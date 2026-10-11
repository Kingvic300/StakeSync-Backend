import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { OnrampService } from './onramp.service.js';

describe('Onramper V2 signed widget links', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const config = {
    get: (k: string) =>
      ({
        'onramp.apiKey': 'pk_test_123',
        'onramp.signingKey': privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        'onramp.baseUrl': 'https://buy.onramper.dev',
        'onramp.usdcId': 'usdc_sol',
        'onramp.defaultFiat': 'NGN',
      })[k],
  } as unknown as ConfigService;
  const onramp = new OnrampService(config);

  it('sends USDC on Solana to the person’s own wallet and signs every core field', () => {
    const { url } = onramp.widgetUrl({ mode: 'buy', wallet: 'So1anaWa11et', partnerContext: 'ss_test', amount: 15000, returnUrl: 'https://app/wallet' });
    const u = new URL(url);
    expect(u.searchParams.get('wallets')).toBe('usdc_sol:So1anaWa11et');
    expect(u.searchParams.get('defaultFiat')).toBe('NGN');
    const fields = u.searchParams.get('sigV2Fields')!.split(',');
    expect(fields).toEqual([...fields].sort());
    expect(fields).toContain('apiKey');
    expect(fields).toContain('wallets');

    // Rebuild the canonical string the way Onramper does and check the signature.
    const query = new URLSearchParams(fields.map((k) => [k, u.searchParams.get(k)!])).toString();
    const canonical = ['ONRAMPER-SIG-V2', u.searchParams.get('sigV2Timestamp'), u.searchParams.get('sigV2Nonce'), 'GET', '/', query, '', createHash('sha256').update('').digest('hex')].join('\n');
    const sig = Buffer.from(u.searchParams.get('sigV2')!.replace(/^v2:/, ''), 'base64');
    expect(verify(null, Buffer.from(canonical), publicKey, sig)).toBe(true);
  });

  it('signs the session reference so it can’t be swapped', () => {
    const u = new URL(onramp.widgetUrl({ mode: 'buy', wallet: 'W', partnerContext: 'ss_session', returnUrl: 'https://x' }).url);
    expect(u.searchParams.get('partnerContext')).toBe('ss_session');
    expect(u.searchParams.get('sigV2Fields')!.split(',')).toContain('partnerContext');
  });

  it('makes a new nonce every time (links are single-use)', () => {
    const a = new URL(onramp.widgetUrl({ mode: 'sell', wallet: 'W', partnerContext: 'ss_x', returnUrl: 'https://x' }).url);
    const b = new URL(onramp.widgetUrl({ mode: 'sell', wallet: 'W', partnerContext: 'ss_x', returnUrl: 'https://x' }).url);
    expect(a.searchParams.get('sigV2Nonce')).not.toBe(b.searchParams.get('sigV2Nonce'));
  });
});
