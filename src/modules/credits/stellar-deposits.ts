import { StrKey } from '@stellar/stellar-sdk';

/**
 * USDC on Stellar, sent to one deposit account with a personal memo. Read-only: deposits are found
 * through Horizon and the server holds no Stellar key for them, so there's nothing to steal here.
 * The money lands in the deposit account itself (the treasury multisig).
 */

/** Circle's USDC issuer on Stellar mainnet. Anything else called "USDC" is ignored. */
export const STELLAR_USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

/** Deposits are on once STELLAR_DEPOSIT_ACCOUNT is a valid account (the treasury). */
export const stellarDepositAccount = () => {
  const a = (process.env.STELLAR_DEPOSIT_ACCOUNT ?? '').trim();
  return StrKey.isValidEd25519PublicKey(a) ? a : null;
};
export const stellarDepositsEnabled = () => stellarDepositAccount() !== null;
export const horizonUrl = () => (process.env.STELLAR_HORIZON_URL || 'https://horizon.stellar.org').replace(/\/$/, '');

/** How a person's memo is stored in deposit_accounts.address (unique there, never a bank number). */
export const memoKey = (memo: string) => `memo:${memo}`;

export interface HorizonPayment {
  id: string;
  /** Horizon's cursor for this record: where the next scan picks up. */
  paging_token?: string;
  type: string;
  to?: string;
  from?: string;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  transaction_successful?: boolean;
  transaction?: { memo_type?: string; memo?: string; successful?: boolean };
  transaction_hash?: string;
  created_at?: string;
  /** invoke_host_function: token movements, e.g. a USDC transfer from a contract wallet (Klyro). */
  asset_balance_changes?: { type?: string; from?: string; to?: string; amount?: string; asset_type?: string; asset_code?: string; asset_issuer?: string }[];
}

export interface StellarArrival {
  /** Horizon operation id: unique, so each payment credits once. */
  id: string;
  memo: string | null;
  /** App units (6 decimals); Stellar amounts have 7, the 7th is dropped. */
  amount: bigint;
  from: string | null;
}

/** "12.3456789" → 12_345_678 (6 decimals, rounded down). Null if it isn't a plain positive amount. */
export function stellarAmountToUnits(amount: string): bigint | null {
  const m = /^(\d{1,15})(?:\.(\d{1,7}))?$/.exec(amount);
  if (!m) return null;
  const stroops = BigInt(m[1]) * 10_000_000n + BigInt((m[2] ?? '').padEnd(7, '0'));
  return stroops / 10n;
}

/** The USDC payments into `account` among Horizon's payment records, with the memo each carried. */
export function stellarArrivals(records: HorizonPayment[], account: string): StellarArrival[] {
  const out: StellarArrival[] = [];
  for (const r of records) {
    if (!['payment', 'path_payment_strict_send', 'path_payment_strict_receive'].includes(r.type)) continue;
    if (r.to !== account || r.transaction_successful === false || r.transaction?.successful === false) continue;
    if (r.asset_type === 'native' || r.asset_code !== 'USDC' || r.asset_issuer !== STELLAR_USDC_ISSUER) continue;
    const amount = r.amount ? stellarAmountToUnits(r.amount) : null;
    if (!amount || amount <= 0n) continue;
    // Exchanges send the memo as an ID memo; some send the same number as a text memo.
    const t = r.transaction;
    const memo = t && (t.memo_type === 'id' || t.memo_type === 'text') && /^\d{1,19}$/.test((t.memo ?? '').trim()) ? (t.memo ?? '').trim().replace(/^0+(?=\d)/, '') : null;
    out.push({ id: r.id, memo, amount, from: r.from ?? null });
  }
  return out;
}

/**
 * Incoming payments that can't become credits: XLM or any coin other than Circle's USDC. Treasury
 * holds USDC only, so these are never credited at a price; support sends them back by hand. XLM
 * meant for credits should come as a path payment that delivers USDC (the app's XLM tab does this).
 */
export function stellarUncredited(records: HorizonPayment[], account: string) {
  const out: { id: string; asset: string; amount: string; memo: string | null; from: string | null }[] = [];
  for (const r of records) {
    if (!['payment', 'path_payment_strict_send', 'path_payment_strict_receive'].includes(r.type)) continue;
    if (r.to !== account || r.transaction_successful === false || r.transaction?.successful === false) continue;
    if (r.asset_type !== 'native' && r.asset_code === 'USDC' && r.asset_issuer === STELLAR_USDC_ISSUER) continue;
    const asset = r.asset_type === 'native' ? 'XLM' : `${r.asset_code ?? '?'}:${r.asset_issuer ?? '?'}`;
    out.push({ id: r.id, asset, amount: r.amount ?? '0', memo: r.transaction?.memo?.trim() || null, from: r.from ?? null });
  }
  return out;
}

export interface ContractArrival {
  hash: string;
  /** App units (6 decimals). */
  amount: bigint;
  from: string;
  at: Date;
}

/**
 * USDC transferred into `account` by a contract call (a smart wallet such as Klyro). These carry no memo,
 * so they're matched to a top-up some other way. One entry per transaction, from a single sender only.
 */
export function stellarContractArrivals(records: HorizonPayment[], account: string): ContractArrival[] {
  const out: ContractArrival[] = [];
  for (const r of records) {
    if (r.type !== 'invoke_host_function' || r.transaction_successful === false || r.transaction?.successful === false) continue;
    if (!r.transaction_hash || !r.created_at) continue;
    const bySender = new Map<string, bigint>();
    for (const c of r.asset_balance_changes ?? []) {
      if (c.type !== 'transfer' || c.to !== account || !c.from) continue;
      if (c.asset_type === 'native' || c.asset_code !== 'USDC' || c.asset_issuer !== STELLAR_USDC_ISSUER) continue;
      const units = c.amount ? stellarAmountToUnits(c.amount) : null;
      if (!units || units <= 0n) continue;
      bySender.set(c.from, (bySender.get(c.from) ?? 0n) + units);
    }
    if (bySender.size !== 1) continue;
    const [[from, amount]] = [...bySender.entries()];
    out.push({ hash: r.transaction_hash.toLowerCase(), amount, from, at: new Date(r.created_at) });
  }
  return out;
}
