import { stellarAmountToUnits, STELLAR_USDC_ISSUER, stellarDepositAccount, horizonUrl } from './stellar-deposits.js';

/**
 * Veil Connect (pilot): a person pays from their Veil wallet, which is a smart contract, so the USDC
 * movement shows on the transaction's operations as `asset_balance_changes` (classic payments are read
 * too). The app gets a hash back from the browser. That is only a claim: this file checks it on Stellar
 * before any credit is given. Accepted once per hash (the deposits table enforces it).
 *
 * Rules: transaction successful; mainnet Horizon; the USDC movement is from the wallet this person
 * linked to their account, to our deposit account, in Circle's USDC.
 */

/** Turned on only when VEIL_ENABLED=true and a Stellar deposit account is set. */
export const veilEnabled = () => process.env.VEIL_ENABLED === 'true' && stellarDepositAccount() !== null;

/** Veil's pilot caps one payment at 1000 USDC. */
export const VEIL_MAX_USDC = 1000;

export interface VeilMovement {
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  type?: string;
  from?: string;
  to?: string;
  amount?: string;
}

export interface VeilOperation {
  type: string;
  to?: string;
  from?: string;
  amount?: string;
  asset_code?: string;
  asset_issuer?: string;
  asset_type?: string;
  asset_balance_changes?: VeilMovement[];
}

export type VeilCheck =
  | { status: 'pending'; reason: string }
  /** `byReference`: the transaction's memo is our reference, so the sender isn't checked. */
  | { status: 'ok'; units: bigint; from: string; byReference: boolean }
  | { status: 'invalid'; reason: string };

/**
 * The USDC that moved from `wallet` to `account` in these operations, in app units. Null when none did.
 * Pure: the Horizon fetch lives in checkVeilPayment.
 */
export function veilUsdcFrom(ops: VeilOperation[], wallet: string, account: string): bigint | null {
  let total = 0n;
  let found = false;
  const usdc = (asset_code?: string, asset_issuer?: string, asset_type?: string) => asset_code === 'USDC' && asset_issuer === STELLAR_USDC_ISSUER && asset_type !== 'native';
  for (const op of ops) {
    if (op.type === 'invoke_host_function') {
      for (const m of op.asset_balance_changes ?? []) {
        if (m.type !== 'transfer' || m.from !== wallet || m.to !== account || !usdc(m.asset_code, m.asset_issuer, m.asset_type)) continue;
        const units = m.amount ? stellarAmountToUnits(m.amount) : null;
        if (!units || units <= 0n) continue;
        total += units;
        found = true;
      }
    } else if (['payment', 'path_payment_strict_send', 'path_payment_strict_receive'].includes(op.type)) {
      if (op.from !== wallet || op.to !== account || !usdc(op.asset_code, op.asset_issuer, op.asset_type)) continue;
      const units = op.amount ? stellarAmountToUnits(op.amount) : null;
      if (!units || units <= 0n) continue;
      total += units;
      found = true;
    }
  }
  return found ? total : null;
}

/**
 * The USDC paid into `account` by one sender, and who that sender is. Null if there are none, or if the
 * payment has more than one sender (we don't guess which one to credit).
 */
export function veilUsdcSender(ops: VeilOperation[], account: string): { units: bigint; from: string } | null {
  const bySender = new Map<string, bigint>();
  for (const op of ops) {
    const moves: { from?: string; to?: string; asset_code?: string; asset_issuer?: string; asset_type?: string; amount?: string; ok: boolean }[] = [];
    if (op.type === 'invoke_host_function') {
      for (const m of op.asset_balance_changes ?? []) moves.push({ from: m.from, to: m.to, asset_code: m.asset_code, asset_issuer: m.asset_issuer, asset_type: m.asset_type, amount: m.amount, ok: m.type === 'transfer' });
    } else if (['payment', 'path_payment_strict_send', 'path_payment_strict_receive'].includes(op.type)) {
      moves.push({ from: op.from, to: op.to, asset_code: op.asset_code, asset_issuer: op.asset_issuer, asset_type: op.asset_type, amount: op.amount, ok: true });
    }
    for (const m of moves) {
      if (!m.ok || m.to !== account || !m.from) continue;
      if (!(m.asset_code === 'USDC' && m.asset_issuer === STELLAR_USDC_ISSUER && m.asset_type !== 'native')) continue;
      const units = m.amount ? stellarAmountToUnits(m.amount) : null;
      if (!units || units <= 0n) continue;
      bySender.set(m.from, (bySender.get(m.from) ?? 0n) + units);
    }
  }
  if (bySender.size !== 1) return null;
  const [[from, units]] = [...bySender.entries()];
  return { units, from };
}

/** Looks the hash up on Stellar and checks it. 404 from Horizon means "not on the ledger yet": pending. */
export async function checkVeilPayment(hash: string, account: string, wallet?: string, reference?: string): Promise<VeilCheck> {
  if (!/^[0-9a-f]{64}$/.test(hash)) return { status: 'invalid', reason: 'That doesn’t look like a Stellar transaction hash.' };
  if (horizonUrl() !== 'https://horizon.stellar.org') return { status: 'invalid', reason: 'Veil payments are only accepted on Stellar mainnet.' };
  const base = `${horizonUrl()}/transactions/${hash}`;
  const tx = await fetch(base, { signal: AbortSignal.timeout(15_000) });
  if (tx.status === 404) return { status: 'pending', reason: 'Not on Stellar yet. Try again in a moment.' };
  if (!tx.ok) throw new Error(`Horizon ${tx.status} for transaction ${hash}`);
  const t = (await tx.json()) as { successful?: boolean; memo_type?: string; memo?: string };
  if (t.successful !== true) return { status: 'invalid', reason: 'That payment failed on Stellar, so nothing was sent.' };
  const opsRes = await fetch(`${base}/operations?limit=200`, { signal: AbortSignal.timeout(15_000) });
  if (!opsRes.ok) throw new Error(`Horizon ${opsRes.status} for operations of ${hash}`);
  const ops = ((await opsRes.json()) as { _embedded?: { records?: VeilOperation[] } })._embedded?.records ?? [];
  // Veil puts our one-time reference in the memo. Only the person who asked for that reference holds it, so
  // the memo proves the payment is theirs and the sender doesn't need to match a linked wallet.
  if (reference && t.memo_type === 'text' && t.memo === reference) {
    const sent = veilUsdcSender(ops, account);
    if (!sent) return { status: 'invalid', reason: 'That transaction doesn’t hold a single USDC payment to Stake-Sync.' };
    return { status: 'ok', units: sent.units, from: sent.from, byReference: true };
  }
  if (wallet) {
    const units = veilUsdcFrom(ops, wallet, account);
    if (units === null) return { status: 'invalid', reason: 'No USDC payment from your Veil wallet to Stake-Sync is in that transaction.' };
    return { status: 'ok', units, from: wallet, byReference: false };
  }
  const sent = veilUsdcSender(ops, account);
  if (!sent) return { status: 'invalid', reason: 'That transaction doesn’t hold a single USDC payment to Stake-Sync.' };
  return { status: 'ok', units: sent.units, from: sent.from, byReference: false };
}
