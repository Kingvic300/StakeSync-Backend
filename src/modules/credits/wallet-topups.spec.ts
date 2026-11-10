import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkEvmTopup, enabledTopupChains, parseTaggedTransfer, taggedTransferData, toAppUnits, topupChain, topupTreasury } from './wallet-topups.js';

const TREASURY = '0x1111111111111111111111111111111111111111';
const base = topupChain('base')!;
const bsc = topupChain('bsc')!;
const HASH = `0x${'ab'.repeat(32)}`;
const pad = (a: string) => `0x${a.replace(/^0x/, '').padStart(64, '0')}`;

/** A fake JSON-RPC node answering the three calls the check makes. */
function node(opts: { input: string; to?: string; status?: string; block?: number; head?: number; logs?: { address: string; topics: string[]; data: string }[] }) {
  const block = opts.block ?? 100;
  return vi.fn(async (_url: string, init: { body: string }) => {
    const { method } = JSON.parse(init.body) as { method: string };
    const result =
      method === 'eth_getTransactionByHash'
        ? { from: '0xABCDEF0000000000000000000000000000000001', to: opts.to ?? base.usdc, input: opts.input, blockNumber: `0x${block.toString(16)}` }
        : method === 'eth_getTransactionReceipt'
          ? { status: opts.status ?? '0x1', blockNumber: `0x${block.toString(16)}`, logs: opts.logs ?? [] }
          : `0x${(opts.head ?? block + 50).toString(16)}`;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
  });
}
const transferLog = (amount: bigint, to = TREASURY, token = base.usdc) => ({
  address: token,
  topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad('0xabcdef0000000000000000000000000000000001'), pad(to)],
  data: `0x${amount.toString(16).padStart(64, '0')}`,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('wallet top-ups on other chains', () => {
  it('round-trips the tagged transfer calldata', () => {
    const data = taggedTransferData(TREASURY, 25_000_000n, '100042');
    expect(parseTaggedTransfer(data)).toEqual({ to: TREASURY, amount: 25_000_000n, tag: '100042' });
  });

  it('rejects calldata that isn’t exactly transfer + tag', () => {
    const plain = taggedTransferData(TREASURY, 1n, '1').slice(0, -16);
    expect(parseTaggedTransfer(plain)).toBeNull();
    expect(parseTaggedTransfer(`0x095ea7b3${taggedTransferData(TREASURY, 1n, '1').slice(10)}`)).toBeNull();
  });

  it('converts token amounts to app units (6 decimals), rounding down', () => {
    expect(toAppUnits(5n * 10n ** 18n, 18)).toBe(5_000_000n);
    expect(toAppUnits(1_234_567n, 6)).toBe(1_234_567n);
  });

  it('turns a chain on only when its company wallet is set and valid', () => {
    vi.stubEnv('TOPUP_TREASURY_BASE', TREASURY.toUpperCase().replace('0X', '0x'));
    vi.stubEnv('TOPUP_TREASURY_BSC', 'not-an-address');
    expect(topupTreasury(base)).toBe(TREASURY);
    expect(topupTreasury(bsc)).toBeNull();
    expect(enabledTopupChains().map((c) => c.id)).toEqual(['base']);
  });

  it('credits a confirmed, tagged USDC transfer to our wallet, by the token’s own event', async () => {
    vi.stubGlobal('fetch', node({ input: taggedTransferData(TREASURY, 10_000_000n, '100042'), logs: [transferLog(10_000_000n)] }));
    await expect(checkEvmTopup(base, TREASURY, HASH, '100042')).resolves.toEqual({ status: 'ok', units: 10_000_000n, from: '0xabcdef0000000000000000000000000000000001' });
  });

  it('handles 18-decimal USDC on BNB Chain', async () => {
    const amount = 3n * 10n ** 18n;
    vi.stubGlobal('fetch', node({ to: bsc.usdc, input: taggedTransferData(TREASURY, amount, '7'), logs: [transferLog(amount, TREASURY, bsc.usdc)] }));
    await expect(checkEvmTopup(bsc, TREASURY, HASH, '7')).resolves.toMatchObject({ status: 'ok', units: 3_000_000n });
  });

  it('refuses someone else’s top-up, even with the real transaction id', async () => {
    vi.stubGlobal('fetch', node({ input: taggedTransferData(TREASURY, 10_000_000n, '100042'), logs: [transferLog(10_000_000n)] }));
    await expect(checkEvmTopup(base, TREASURY, HASH, '999')).resolves.toMatchObject({ status: 'invalid' });
  });

  it('waits for enough confirmations', async () => {
    vi.stubGlobal('fetch', node({ input: taggedTransferData(TREASURY, 10_000_000n, '1'), logs: [transferLog(10_000_000n)], block: 100, head: 102 }));
    await expect(checkEvmTopup(base, TREASURY, HASH, '1')).resolves.toEqual({ status: 'pending', reason: 'confirming' });
  });

  it('refuses failed transactions, other tokens and transfers that never reached us', async () => {
    const input = taggedTransferData(TREASURY, 10_000_000n, '1');
    vi.stubGlobal('fetch', node({ input, status: '0x0' }));
    await expect(checkEvmTopup(base, TREASURY, HASH, '1')).resolves.toMatchObject({ status: 'invalid' });
    vi.stubGlobal('fetch', node({ input, to: '0x2222222222222222222222222222222222222222' }));
    await expect(checkEvmTopup(base, TREASURY, HASH, '1')).resolves.toMatchObject({ status: 'invalid' });
    vi.stubGlobal('fetch', node({ input, logs: [transferLog(10_000_000n, '0x3333333333333333333333333333333333333333')] }));
    await expect(checkEvmTopup(base, TREASURY, HASH, '1')).resolves.toMatchObject({ status: 'invalid' });
  });
});
