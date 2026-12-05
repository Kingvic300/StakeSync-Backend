import { stellarDepositAccount } from './stellar-deposits.js';

/**
 * Klyro Connect: a person pays USDC on Stellar from their Klyro passkey wallet, in Klyro's popup.
 *
 * Flow: the server creates a Klyro payment request (to our deposit account, the amount, and our one-time
 * reference as the memo). The browser opens the popup with that request id; the person approves with their
 * passkey; the browser gets a hash back. The hash is only a claim: deposits.service checks it on Horizon
 * (checkVeilPayment, which reads any Stellar USDC payment) and credits only a payment whose memo is the
 * reference this person was issued.
 *
 * API (https://klyro-w48l.vercel.app/llms.txt): POST /v1/connect/payment-requests, header x-klyro-key. Mainnet
 * only, no sandbox. Klyro bills 0.5% per paid request from the app's prepaid USDC balance, not from the payment.
 *
 * Env: KLYRO_ENABLED=true, KLYRO_APP_ID (app_…, public, for the popup), KLYRO_API_KEY (secret, server only),
 * KLYRO_API_URL (default https://klyro-21k9.onrender.com), KLYRO_CONNECT_URL (popup host, default
 * https://klyro-w48l.vercel.app). The app's origins must be registered in Klyro's developer dashboard.
 */

export const klyroEnabled = () => process.env.KLYRO_ENABLED === 'true' && Boolean(process.env.KLYRO_APP_ID) && Boolean(process.env.KLYRO_API_KEY) && stellarDepositAccount() !== null;
export const klyroAppId = () => process.env.KLYRO_APP_ID ?? '';
export const klyroConnectUrl = () => (process.env.KLYRO_CONNECT_URL || 'https://klyro-w48l.vercel.app').replace(/\/$/, '');
const klyroApiUrl = () => (process.env.KLYRO_API_URL || 'https://klyro-21k9.onrender.com').replace(/\/$/, '');

/** One payment is capped at 1000 USDC, as before. */
export const KLYRO_MAX_USDC = 1000;

export interface KlyroPaymentRequest {
  id: string;
  url?: string;
  status?: string;
}

/** Creates a payment request the person pays in Klyro's popup. Amount, recipient and memo are fixed by it. */
export async function createKlyroPaymentRequest(input: { to: string; amount: string; memo: string; expiresInSecs: number }): Promise<KlyroPaymentRequest> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const key = process.env.KLYRO_API_KEY;
  if (!key) throw new Error('KLYRO_API_KEY is not set');
  headers['x-klyro-key'] = key;
  const res = await fetch(`${klyroApiUrl()}/v1/connect/payment-requests`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ to: input.to, asset: 'USDC', amount: input.amount, memo: input.memo, expiresInSecs: input.expiresInSecs }),
    // Klyro's API is on Render and can take 30-60s to wake from idle; Klyro's own app waits 60s.
    signal: AbortSignal.timeout(65_000),
  });
  // Errors are { error, code }; 402 balance_required means the app's prepaid balance in Klyro's console is empty.
  const body = (await res.json().catch(() => ({}))) as { id?: string; url?: string; status?: string; error?: string; code?: string };
  if (!res.ok || !body.id) throw new Error(`Klyro payment request failed (${res.status} ${body.code ?? ''}): ${body.error ?? 'no id'}`);
  return { id: body.id, url: body.url, status: body.status };
}
