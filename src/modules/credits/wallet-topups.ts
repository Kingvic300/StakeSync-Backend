import { Connection, PublicKey, type ParsedTransactionWithMeta } from '@solana/web3.js';

/**
 * Buying credits from a wallet on another chain. The person's own wallet swaps whatever they hold
 * into USDC on that chain (in the app), then sends USDC to the company wallet for that chain with
 * their tag attached. Every chain's company wallet holds USDC only, so a price crash in any other
 * coin never touches us. 1 USDC = 10 credits, at least 1.
 *
 * The tag is the person's deposit memo number. It is part of the transaction they signed, so
 * nobody else can claim their payment by quoting its id:
 *  - EVM chains: an ERC-20 transfer(to, amount) whose calldata carries 8 extra bytes, the tag as a
 *    big-endian uint64. Token contracts ignore trailing calldata.
 *  - Solana: a USDC transfer plus a Memo instruction reading `stakesync:<tag>`.
 *
 * Read-only: the server holds no key for any of these wallets.
 */

export type TopupChainId = 'solana' | 'base' | 'bsc' | 'ethereum' | 'arbitrum' | 'polygon';

export interface TopupChain {
  id: TopupChainId;
  name: string;
  kind: 'evm' | 'solana';
  /** EVM chain id; 0 for Solana */
  chainId: number;
  /** USDC token contract (EVM) or mint (Solana) */
  usdc: string;
  decimals: number;
  /** The chain's native coin, for the app's swap step */
  native: string;
  /** Blocks on top before a payment counts (EVM). Solana waits for finalized. */
  confirmations: number;
  defaultRpc: string;
  explorer: string;
}

export const TOPUP_CHAINS: TopupChain[] = [
  { id: 'solana', name: 'Solana', kind: 'solana', chainId: 0, usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, native: 'SOL', confirmations: 0, defaultRpc: 'https://api.mainnet-beta.solana.com', explorer: 'https://solscan.io/tx/' },
  { id: 'base', name: 'Base', kind: 'evm', chainId: 8453, usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6, native: 'ETH', confirmations: 10, defaultRpc: 'https://mainnet.base.org', explorer: 'https://basescan.org/tx/' },
  { id: 'bsc', name: 'BNB Chain', kind: 'evm', chainId: 56, usdc: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', decimals: 18, native: 'BNB', confirmations: 15, defaultRpc: 'https://bsc-dataseed.bnbchain.org', explorer: 'https://bscscan.com/tx/' },
  { id: 'ethereum', name: 'Ethereum', kind: 'evm', chainId: 1, usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6, native: 'ETH', confirmations: 12, defaultRpc: 'https://ethereum-rpc.publicnode.com', explorer: 'https://etherscan.io/tx/' },
  { id: 'arbitrum', name: 'Arbitrum', kind: 'evm', chainId: 42161, usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', decimals: 6, native: 'ETH', confirmations: 20, defaultRpc: 'https://arb1.arbitrum.io/rpc', explorer: 'https://arbiscan.io/tx/' },
  { id: 'polygon', name: 'Polygon', kind: 'evm', chainId: 137, usdc: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', decimals: 6, native: 'POL', confirmations: 32, defaultRpc: 'https://polygon-bor-rpc.publicnode.com', explorer: 'https://polygonscan.com/tx/' },
];

const envKey = (id: TopupChainId) => id.toUpperCase();

const SUPPORT_EMAIL = 'stakesync2@gmail.com';

/** The company USDC wallet for a chain, from TOPUP_TREASURY_<CHAIN>. Null (chain off) if unset or malformed. */
export function topupTreasury(chain: TopupChain): string | null {
  const v = (process.env[`TOPUP_TREASURY_${envKey(chain.id)}`] ?? '').trim();
  if (!v) return null;
  if (chain.kind === 'evm') return /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : null;
  try {
    return new PublicKey(v).toBase58();
  } catch {
    return null;
  }
}

export const topupRpc = (chain: TopupChain) => (process.env[`TOPUP_RPC_${envKey(chain.id)}`] || chain.defaultRpc).trim();

/** Chains with a company wallet set, as the app needs them. */
export function enabledTopupChains() {
  return TOPUP_CHAINS.flatMap((c) => {
    const treasury = topupTreasury(c);
    return treasury ? [{ id: c.id, name: c.name, kind: c.kind, chainId: c.chainId, usdc: c.usdc, decimals: c.decimals, native: c.native, treasury, explorer: c.explorer }] : [];
  });
}

export const topupChain = (id: string) => TOPUP_CHAINS.find((c) => c.id === id) ?? null;

/** Amounts in a token's own decimals → app units (6 decimals), rounded down. */
export function toAppUnits(amount: bigint, decimals: number) {
  return decimals >= 6 ? amount / 10n ** BigInt(decimals - 6) : amount * 10n ** BigInt(6 - decimals);
}

// ---------- EVM ----------

const TRANSFER = 'a9059cbb';
/** keccak256("Transfer(address,address,uint256)") */
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** transfer(to, amount) calldata with the 8-byte tag appended. Null if it isn't exactly that shape. */
export function parseTaggedTransfer(input: string) {
  const hex = input.toLowerCase().replace(/^0x/, '');
  if (hex.length !== 8 + 64 + 64 + 16 || !hex.startsWith(TRANSFER) || !/^[0-9a-f]+$/.test(hex)) return null;
  const toWord = hex.slice(8, 72);
  if (!/^0{24}/.test(toWord)) return null;
  return { to: `0x${toWord.slice(24)}`, amount: BigInt(`0x${hex.slice(72, 136)}`), tag: BigInt(`0x${hex.slice(136)}`).toString() };
}

/** The calldata the app sends: transfer(to, amount) + tag. Exported for tests and the app's reference. */
export function taggedTransferData(to: string, amount: bigint, tag: string) {
  const word = (h: string) => h.padStart(64, '0');
  return `0x${TRANSFER}${word(to.toLowerCase().replace(/^0x/, ''))}${word(amount.toString(16))}${BigInt(tag).toString(16).padStart(16, '0')}`;
}

interface EvmTx {
  from: string;
  to: string | null;
  input: string;
  blockNumber: string | null;
}
interface EvmReceipt {
  status: string;
  blockNumber: string;
  logs: { address: string; topics: string[]; data: string }[];
}

export type TopupCheck = { status: 'pending'; reason: string } | { status: 'ok'; units: bigint; from: string | null } | { status: 'invalid'; reason: string };

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? 'RPC error');
  return body.result as T;
}

/** Checks one EVM transaction against the chain: a tagged USDC transfer to our wallet, confirmed. */
export async function checkEvmTopup(chain: TopupChain, treasury: string, hash: string, tag: string): Promise<TopupCheck> {
  const url = topupRpc(chain);
  const tx = await rpc<EvmTx | null>(url, 'eth_getTransactionByHash', [hash]);
  if (!tx) return { status: 'pending', reason: 'not_seen' };
  // Smart-contract wallets (Coinbase Smart Wallet, Safe, other account-abstraction wallets) send through
  // their own contract, so the tagged transfer isn't visible here. The app asks for a regular wallet.
  const smartWallet = ` If you sent it from a smart wallet (Coinbase Smart Wallet, Safe), we can’t match it automatically: email ${SUPPORT_EMAIL} with the transaction id for a refund, and use a regular wallet such as MetaMask, Trust or Rabby next time.`;
  if ((tx.to ?? '').toLowerCase() !== chain.usdc) return { status: 'invalid', reason: `That transaction isn’t a direct USDC transfer on ${chain.name}.${smartWallet}` };
  const call = parseTaggedTransfer(tx.input);
  if (!call || call.to !== treasury) return { status: 'invalid', reason: `That transaction isn’t a Stake-Sync top-up.${smartWallet}` };
  if (call.tag !== tag) return { status: 'invalid', reason: 'That top-up belongs to another account.' };
  if (!tx.blockNumber) return { status: 'pending', reason: 'unconfirmed' };
  const receipt = await rpc<EvmReceipt | null>(url, 'eth_getTransactionReceipt', [hash]);
  if (!receipt) return { status: 'pending', reason: 'unconfirmed' };
  if (receipt.status !== '0x1') return { status: 'invalid', reason: 'That transaction failed on the network, so nothing was sent.' };
  const head = BigInt(await rpc<string>(url, 'eth_blockNumber', []));
  if (head - BigInt(receipt.blockNumber) + 1n < BigInt(chain.confirmations)) return { status: 'pending', reason: 'confirming' };
  // Trust the token's own Transfer event, not just the calldata.
  const pad = (a: string) => `0x${a.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
  let received = 0n;
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== chain.usdc || l.topics[0] !== TRANSFER_TOPIC || l.topics[2]?.toLowerCase() !== pad(treasury)) continue;
    received += BigInt(l.data);
  }
  if (received <= 0n) return { status: 'invalid', reason: 'No USDC reached Stake-Sync in that transaction.' };
  return { status: 'ok', units: toAppUnits(received, chain.decimals), from: tx.from.toLowerCase() };
}

// ---------- Solana ----------

const MEMO_PROGRAMS = new Set(['MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', 'Memo1UhkJRfHyvLMcVucJwxXeuD728EVVDkqLHi9']);
export const solanaTopupMemo = (tag: string) => `stakesync:${tag}`;

/** The memo texts in a parsed transaction. */
export function solanaMemos(tx: ParsedTransactionWithMeta) {
  const out: string[] = [];
  for (const ix of tx.transaction.message.instructions) {
    if (!MEMO_PROGRAMS.has(ix.programId.toBase58())) continue;
    if ('parsed' in ix && typeof ix.parsed === 'string') out.push(ix.parsed.trim());
  }
  return out;
}

/** USDC (base units) that `owner` gained in the transaction, from the chain's before/after balances. */
export function solanaUsdcGained(tx: ParsedTransactionWithMeta, mint: string, owner: string) {
  if (!tx.meta || tx.meta.err) return 0n;
  const pre = new Map<number, bigint>();
  for (const b of tx.meta.preTokenBalances ?? []) if (b.mint === mint) pre.set(b.accountIndex, BigInt(b.uiTokenAmount.amount));
  let gained = 0n;
  for (const b of tx.meta.postTokenBalances ?? []) {
    if (b.mint !== mint || b.owner !== owner) continue;
    const d = BigInt(b.uiTokenAmount.amount) - (pre.get(b.accountIndex) ?? 0n);
    if (d > 0n) gained += d;
  }
  return gained;
}

export async function checkSolanaTopup(chain: TopupChain, treasury: string, signature: string, tag: string): Promise<TopupCheck> {
  const conn = new Connection(topupRpc(chain), 'finalized');
  const tx = await conn.getParsedTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
  if (!tx) return { status: 'pending', reason: 'confirming' };
  if (tx.meta?.err) return { status: 'invalid', reason: 'That transaction failed on the network, so nothing was sent.' };
  if (!solanaMemos(tx).includes(solanaTopupMemo(tag))) return { status: 'invalid', reason: 'That transaction isn’t a Stake-Sync top-up for this account.' };
  const gained = solanaUsdcGained(tx, chain.usdc, treasury);
  if (gained <= 0n) return { status: 'invalid', reason: 'No USDC reached Stake-Sync in that transaction.' };
  const from = tx.transaction.message.accountKeys.find((k) => k.signer)?.pubkey.toBase58() ?? null;
  return { status: 'ok', units: toAppUnits(gained, chain.decimals), from };
}
