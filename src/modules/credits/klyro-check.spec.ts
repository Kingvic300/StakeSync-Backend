import { describe, expect, it } from 'vitest';
import { STELLAR_USDC_ISSUER } from './stellar-deposits.js';
import { klyroUsdcFrom, klyroUsdcSender, type KlyroOperation } from './klyro-check.js';

const WALLET = 'CAKLYROWALLETCONTRACTADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
const TREASURY = 'GTREASURYACCOUNTXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';

const usdc = { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: STELLAR_USDC_ISSUER };
const klyroOp = (changes: object[]): KlyroOperation => ({ type: 'invoke_host_function', asset_balance_changes: changes as KlyroOperation['asset_balance_changes'] });
const transfer = { ...usdc, type: 'transfer', from: WALLET, to: TREASURY, amount: '20.0000000' };

describe('klyroUsdcFrom', () => {
  it('reads a USDC transfer from the linked wallet to the treasury', () => {
    expect(klyroUsdcFrom([klyroOp([transfer])], WALLET, TREASURY)).toBe(20_000_000n);
  });

  it('adds up several movements in one transaction', () => {
    expect(klyroUsdcFrom([klyroOp([transfer, { ...transfer, amount: '5.5000000' }])], WALLET, TREASURY)).toBe(25_500_000n);
  });

  it('ignores a payer that is not the linked wallet', () => {
    expect(klyroUsdcFrom([klyroOp([{ ...transfer, from: 'CASOMEONEELSE' }])], WALLET, TREASURY)).toBeNull();
  });

  it('ignores a destination that is not the treasury', () => {
    expect(klyroUsdcFrom([klyroOp([{ ...transfer, to: 'GSOMEOTHERACCOUNT' }])], WALLET, TREASURY)).toBeNull();
  });

  it('ignores a coin that is not Circle USDC', () => {
    expect(klyroUsdcFrom([klyroOp([{ ...transfer, asset_code: 'USDC', asset_issuer: 'GFAKEISSUER' }])], WALLET, TREASURY)).toBeNull();
    expect(klyroUsdcFrom([klyroOp([{ ...transfer, asset_code: 'EURC' }])], WALLET, TREASURY)).toBeNull();
  });

  it('ignores movements that are not transfers', () => {
    expect(klyroUsdcFrom([klyroOp([{ ...transfer, type: 'burn' }])], WALLET, TREASURY)).toBeNull();
  });

  it('reads a classic USDC payment too', () => {
    const payment: KlyroOperation = { type: 'payment', ...usdc, from: WALLET, to: TREASURY, amount: '3.0000000' };
    expect(klyroUsdcFrom([payment], WALLET, TREASURY)).toBe(3_000_000n);
  });

  it('finds the single sender without knowing the wallet in advance', () => {
    expect(klyroUsdcSender([klyroOp([transfer])], TREASURY)).toEqual({ units: 20_000_000n, from: WALLET });
  });

  it('rejects a payment with more than one sender', () => {
    expect(klyroUsdcSender([klyroOp([transfer, { ...transfer, from: 'CAOTHERWALLET' }])], TREASURY)).toBeNull();
  });
});
