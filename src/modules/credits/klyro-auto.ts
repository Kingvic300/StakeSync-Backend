import { StrKey } from '@stellar/stellar-sdk';

/**
 * Automatic Klyro withdrawals: the server sends a withdrawal to a person's linked Klyro wallet by itself,
 * but only inside these limits. Anything outside them waits for a person to approve it, as usual.
 *
 * Defaults: on, at most 500 USDC in one payout, and no wait between payouts (the daily withdrawal
 * limit still applies). Set KLYRO_AUTO_PAYOUT_MAX_USDC and KLYRO_AUTO_PAYOUT_WINDOW_HOURS to change
 * them; KLYRO_AUTO_PAYOUT_ENABLED=false turns it off.
 */

export const klyroAutoEnabled = () => process.env.KLYRO_AUTO_PAYOUT_ENABLED !== 'false';
export const klyroAutoMaxUsd = () => Number(process.env.KLYRO_AUTO_PAYOUT_MAX_USDC || 500);
export const klyroAutoWindowHours = () => Number(process.env.KLYRO_AUTO_PAYOUT_WINDOW_HOURS || 0);

export type KlyroAutoCheck = { ok: true } | { ok: false; reason: 'disabled' | 'not_contract' | 'over_cap' | 'window_open' };

/**
 * Whether one withdrawal may go out automatically. `lastAutoAt` is when this person's last automatic
 * Klyro payout was sent (null if never). The window is per person, so one account can't drain the
 * treasury in pieces.
 */
export function klyroAutoCheck(input: { address: string; amountUsd: number; lastAutoAt: Date | null; now?: Date }): KlyroAutoCheck {
  if (!klyroAutoEnabled()) return { ok: false, reason: 'disabled' };
  if (!StrKey.isValidContract(input.address)) return { ok: false, reason: 'not_contract' };
  if (!(input.amountUsd > 0) || input.amountUsd > klyroAutoMaxUsd()) return { ok: false, reason: 'over_cap' };
  const now = input.now ?? new Date();
  if (input.lastAutoAt && now.getTime() - input.lastAutoAt.getTime() < klyroAutoWindowHours() * 3600_000) {
    return { ok: false, reason: 'window_open' };
  }
  return { ok: true };
}
