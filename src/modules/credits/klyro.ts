import { createHmac, timingSafeEqual } from 'node:crypto';
import { stellarDepositAccount } from './stellar-deposits.js';

/**
 * Klyro Connect: a person pays USDC on Stellar from their Klyro passkey wallet, in Klyro's popup.
 *
 * Flow: the server creates a Klyro payment request (to our deposit account, the amount, our one-time
 * reference in `metadata`, and a memo the payer reads in Klyro). The browser opens the popup with that
 * request id; the person approves with their passkey; the browser gets a hash back. The hash is only a
 * claim: deposits.service credits it once Klyro's record says this request was paid in that transaction
 * and Stellar shows the USDC reached us (checkKlyroPayment). The payment itself carries no memo.
 *
 * API (https://klyro.usestakesync.xyz/llms.txt): POST /v1/connect/payment-requests, header x-klyro-key. Mainnet
 * only, no sandbox. Klyro keeps 0.5% of each paid request. We send feePaidBy "merchant", so the member pays
 * exactly the amount asked and the fee comes out of the payment (or out of our prepaid balance when the
 * payer's wallet can't split it): up to 0.5% less than the member paid reaches us.
 *
 * Env: KLYRO_ENABLED=true, KLYRO_APP_ID (app_…, public, for the popup), KLYRO_API_KEY (secret, server only),
 * KLYRO_API_URL (default https://api.klyro.usestakesync.xyz), KLYRO_CONNECT_URL (popup host, default
 * https://klyro.usestakesync.xyz). The app's origins must be registered in Klyro's developer dashboard.
 */

export const klyroEnabled = () => process.env.KLYRO_ENABLED === 'true' && Boolean(process.env.KLYRO_APP_ID) && Boolean(process.env.KLYRO_API_KEY) && stellarDepositAccount() !== null;
export const klyroAppId = () => process.env.KLYRO_APP_ID ?? '';
export const klyroConnectUrl = () => (process.env.KLYRO_CONNECT_URL || 'https://klyro.usestakesync.xyz').replace(/\/$/, '');
const klyroApiUrl = () => (process.env.KLYRO_API_URL || 'https://api.klyro.usestakesync.xyz').replace(/\/$/, '');

/** One payment is capped at 1000 USDC, as before. */
export const KLYRO_MAX_USDC = 1000;

export interface KlyroPaymentRequest {
  id: string;
  url?: string;
  status?: string;
}

/** Creates a payment request the person pays in Klyro's popup. Amount, recipient and memo are fixed by it. */
export async function createKlyroPaymentRequest(input: { to: string; amount: string; reference: string; memo: string; expiresInSecs: number }): Promise<KlyroPaymentRequest> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const key = process.env.KLYRO_API_KEY;
  if (!key) throw new Error('KLYRO_API_KEY is not set');
  headers['x-klyro-key'] = key;
  const res = await fetch(`${klyroApiUrl()}/v1/connect/payment-requests`, {
    method: 'POST',
    headers,
    // feePaidBy is pinned: with "payer" the member would pay amount + 0.5%, which settleKlyro rejects.
    // The one-time reference makes a retried create return the same request. Klyro shows the memo to the payer,
    // so the reference goes in metadata, which only we get back.
    body: JSON.stringify({ to: input.to, asset: 'USDC', amount: input.amount, memo: input.memo, expiresInSecs: input.expiresInSecs, feePaidBy: 'merchant', idempotencyKey: input.reference, metadata: { reference: input.reference } }),
    // Generous timeout: Klyro's API can be slow to answer after it has been idle.
    signal: AbortSignal.timeout(65_000),
  });
  // Errors are { error, code }; 402 balance_required means the app's prepaid balance in Klyro's console is empty.
  const body = (await res.json().catch(() => ({}))) as { id?: string; url?: string; status?: string; error?: string; code?: string };
  if (!res.ok || !body.id) throw new Error(`Klyro payment request failed (${res.status} ${body.code ?? ''}): ${body.error ?? 'no id'}`);
  return { id: body.id, url: body.url, status: body.status };
}

export interface KlyroPaidRequest {
  id: string;
  status: string;
  paidTx: string | null;
  paidBy: string | null;
  to: string | null;
  /** What we asked for (Klyro's requestedAmount). */
  amount: string | null;
  /** Our one-time reference: in metadata, or in the memo on requests made before 2026-12-24. */
  reference: string | null;
  /** What the payer paid (the full amount). */
  paidAmount: string | null;
  /** Klyro's 0.5% (its `fee`), taken from the payment ("0" when charged to our prepaid balance instead). */
  klyroFee: string | null;
  /** What reached us: paidAmount less klyroFee. */
  receivedAmount: string | null;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null);

function parseRequest(b: Record<string, unknown>): KlyroPaidRequest {
  return {
    id: String(b.id),
    status: String(b.status ?? ''),
    paidTx: str(b.paidTx),
    paidBy: str(b.paidBy),
    to: str(b.to),
    // requestedAmount and fee since 2026-12-05; amount and klyroFee are deprecated (sent until 2027-03-05).
    amount: str(b.requestedAmount) ?? str(b.amount),
    reference: str((b.metadata as { reference?: unknown } | null | undefined)?.reference) ?? str(b.memo),
    paidAmount: str(b.paidAmount),
    klyroFee: str(b.fee) ?? str(b.klyroFee),
    receivedAmount: str(b.receivedAmount),
  };
}

async function klyroGet(path: string) {
  const key = process.env.KLYRO_API_KEY;
  if (!key) throw new Error('KLYRO_API_KEY is not set');
  const res = await fetch(`${klyroApiUrl()}/v1/connect${path}`, { headers: { 'x-klyro-key': key }, signal: AbortSignal.timeout(65_000) });
  const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Klyro ${path} failed (${res.status} ${String(b.code ?? '')}): ${String(b.error ?? '')}`);
  return b;
}

/**
 * Klyro's record of one payment request. A Klyro wallet is a smart contract, so its payment carries no memo
 * on Stellar: Klyro's record (paid, by which wallet, in which transaction, for how much) ties it to the request.
 */
export async function getKlyroPaymentRequest(id: string): Promise<KlyroPaidRequest> {
  const b = await klyroGet(`/payment-requests/${encodeURIComponent(id)}`);
  if (typeof b.id !== 'string') throw new Error('Klyro request lookup returned no id');
  return parseRequest(b);
}

/** The request a transaction paid, if it was one of ours; null if none. */
export async function findKlyroRequestByTx(hash: string): Promise<KlyroPaidRequest | null> {
  const b = await klyroGet(`/payment-requests?paidTx=${encodeURIComponent(hash)}`);
  const items = Array.isArray(b.items) ? (b.items as Record<string, unknown>[]) : [];
  const hit = items.find((i) => typeof i.id === 'string');
  return hit ? parseRequest(hit) : null;
}

/**
 * Whether `received` (app units) is what reaches us for a payment of `requested`: the full amount (fee
 * charged to our balance) or the amount less Klyro's 0.5% (a unit of rounding either way).
 */
export function klyroReceivedFits(requested: bigint, received: bigint): boolean {
  if (received === requested) return true;
  const net = requested - (requested * 5n) / 1000n;
  return received >= net - 1n && received <= net + 1n;
}

/**
 * Checks X-Klyro-Signature (`t=<unix seconds>,v1=<hex>`): HMAC-SHA256 of `<t>.<raw body>` with the app's
 * webhook secret, within 5 minutes. From Klyro's llms.txt.
 */
export function verifyKlyroWebhook(rawBody: string, header: string | undefined, secret: string, nowSecs = Date.now() / 1000): boolean {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=') as [string, string]));
  const t = Number(parts.t);
  if (!t || Math.abs(nowSecs - t) > 300) return false;
  const want = Buffer.from(createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex'));
  const got = Buffer.from(parts.v1 ?? '');
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Whether an address (G, C or M) or username is a Klyro wallet, from GET /v1/connect/accounts/:addressOrUsername. */
export async function klyroAccount(addressOrUsername: string): Promise<{ address: string | null; isKlyro: boolean; canReceiveUsdc: boolean | null }> {
  const b = await klyroGet(`/accounts/${encodeURIComponent(addressOrUsername)}`);
  const can = (b.canReceive ?? {}) as { USDC?: boolean | null };
  return { address: str(b.address), isKlyro: b.isKlyro === true, canReceiveUsdc: typeof can.USDC === 'boolean' ? can.USDC : null };
}
