import { describe, expect, it } from 'vitest';
import { STELLAR_USDC_ISSUER, stellarAmountToUnits, stellarArrivals, stellarUncredited, type HorizonPayment } from './stellar-deposits.js';

const ACCOUNT = 'GCBTZNFG23ZGMFRFQFAS3ZZD4C4767GFBHZG7XBAR3OE5PZOECED2YGX';
const pay = (p: Partial<HorizonPayment>): HorizonPayment => ({
  id: '1',
  type: 'payment',
  to: ACCOUNT,
  from: 'GSENDER',
  amount: '25.0000000',
  asset_type: 'credit_alphanum4',
  asset_code: 'USDC',
  asset_issuer: STELLAR_USDC_ISSUER,
  transaction_successful: true,
  transaction: { memo_type: 'id', memo: '100001', successful: true },
  ...p,
});

describe('Stellar USDC deposits', () => {
  it('converts Stellar amounts (7 decimals) to app units (6), rounding down', () => {
    expect(stellarAmountToUnits('25')).toBe(25_000_000n);
    expect(stellarAmountToUnits('12.3456789')).toBe(12_345_678n);
    expect(stellarAmountToUnits('0.0000009')).toBe(0n);
    expect(stellarAmountToUnits('-1')).toBeNull();
    expect(stellarAmountToUnits('1e5')).toBeNull();
  });

  it('credits a USDC payment to the account, with its memo', () => {
    expect(stellarArrivals([pay({})], ACCOUNT)).toEqual([{ id: '1', memo: '100001', amount: 25_000_000n, from: 'GSENDER' }]);
  });

  it('accepts the memo number sent as text, and path payments that deliver USDC', () => {
    expect(stellarArrivals([pay({ transaction: { memo_type: 'text', memo: ' 100001 ' } })], ACCOUNT)[0].memo).toBe('100001');
    expect(stellarArrivals([pay({ type: 'path_payment_strict_send' })], ACCOUNT)).toHaveLength(1);
  });

  it('ignores fake USDC, XLM, outgoing payments, failed ones and dust', () => {
    const fake = pay({ asset_issuer: 'GFAKEISSUERFAKEISSUERFAKEISSUERFAKEISSUERFAKEISSUERFAKE' });
    const xlm = pay({ asset_type: 'native', asset_code: undefined, asset_issuer: undefined });
    const outgoing = pay({ to: 'GSOMEONEELSE' });
    const failed = pay({ transaction_successful: false });
    const dust = pay({ amount: '0.0000001' });
    const other = pay({ type: 'create_account' });
    expect(stellarArrivals([fake, xlm, outgoing, failed, dust, other], ACCOUNT)).toEqual([]);
  });

  it('keeps a payment with no usable memo, so it can be refunded by hand', () => {
    const [a] = stellarArrivals([pay({ transaction: { memo_type: 'text', memo: 'hello' } })], ACCOUNT);
    expect(a.memo).toBeNull();
    expect(stellarArrivals([pay({ transaction: { memo_type: 'none' } })], ACCOUNT)[0].memo).toBeNull();
  });

  it('credits XLM converted to USDC on the way in (a path payment that delivers USDC)', () => {
    expect(stellarArrivals([pay({ type: 'path_payment_strict_receive' })], ACCOUNT)).toHaveLength(1);
    expect(stellarUncredited([pay({ type: 'path_payment_strict_receive' })], ACCOUNT)).toEqual([]);
  });

  it('never credits plain XLM or other coins, and lists them for a manual refund', () => {
    const xlm = pay({ id: '2', asset_type: 'native', asset_code: undefined, asset_issuer: undefined, amount: '70.0000000' });
    const fake = pay({ id: '3', asset_issuer: 'GFAKEISSUER' });
    expect(stellarArrivals([xlm, fake], ACCOUNT)).toEqual([]);
    expect(stellarUncredited([xlm, fake, pay({})], ACCOUNT)).toEqual([
      { id: '2', asset: 'XLM', amount: '70.0000000', memo: '100001', from: 'GSENDER' },
      { id: '3', asset: 'USDC:GFAKEISSUER', amount: '25.0000000', memo: '100001', from: 'GSENDER' },
    ]);
  });
});
