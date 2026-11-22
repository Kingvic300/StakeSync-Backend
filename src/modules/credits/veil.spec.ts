import { describe, expect, it } from 'vitest';
import { STELLAR_USDC_ISSUER } from './stellar-deposits.js';
import { veilUsdcFrom, veilUsdcSender, type VeilOperation } from './veil.js';

const WALLET = 'CAVEILWALLETCONTRACTADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
const TREASURY = 'GTREASURYACCOUNTXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';

const usdc = { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: STELLAR_USDC_ISSUER };
const veilOp = (changes: object[]): VeilOperation => ({ type: 'invoke_host_function', asset_balance_changes: changes as VeilOperation['asset_balance_changes'] });
const transfer = { ...usdc, type: 'transfer', from: WALLET, to: TREASURY, amount: '20.0000000' };

describe('veilUsdcFrom', () => {
  it('reads a USDC transfer from the linked wallet to the treasury', () => {
    expect(veilUsdcFrom([veilOp([transfer])], WALLET, TREASURY)).toBe(20_000_000n);
  });

  it('adds up several movements in one transaction', () => {
    expect(veilUsdcFrom([veilOp([transfer, { ...transfer, amount: '5.5000000' }])], WALLET, TREASURY)).toBe(25_500_000n);
  });

  it('ignores a payer that is not the linked wallet', () => {
    expect(veilUsdcFrom([veilOp([{ ...transfer, from: 'CASOMEONEELSE' }])], WALLET, TREASURY)).toBeNull();
  });

  it('ignores a destination that is not the treasury', () => {
    expect(veilUsdcFrom([veilOp([{ ...transfer, to: 'GSOMEOTHERACCOUNT' }])], WALLET, TREASURY)).toBeNull();
  });

  it('ignores a coin that is not Circle USDC', () => {
    expect(veilUsdcFrom([veilOp([{ ...transfer, asset_code: 'USDC', asset_issuer: 'GFAKEISSUER' }])], WALLET, TREASURY)).toBeNull();
    expect(veilUsdcFrom([veilOp([{ ...transfer, asset_code: 'EURC' }])], WALLET, TREASURY)).toBeNull();
  });

  it('ignores movements that are not transfers', () => {
    expect(veilUsdcFrom([veilOp([{ ...transfer, type: 'burn' }])], WALLET, TREASURY)).toBeNull();
  });

  it('reads a classic USDC payment too', () => {
    const payment: VeilOperation = { type: 'payment', ...usdc, from: WALLET, to: TREASURY, amount: '3.0000000' };
    expect(veilUsdcFrom([payment], WALLET, TREASURY)).toBe(3_000_000n);
  });

  it('finds the single sender without knowing the wallet in advance', () => {
    expect(veilUsdcSender([veilOp([transfer])], TREASURY)).toEqual({ units: 20_000_000n, from: WALLET });
  });

  it('rejects a payment with more than one sender', () => {
    expect(veilUsdcSender([veilOp([transfer, { ...transfer, from: 'CAOTHERWALLET' }])], TREASURY)).toBeNull();
  });
});
