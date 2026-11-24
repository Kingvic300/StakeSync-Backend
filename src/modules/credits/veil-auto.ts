import { StrKey } from '@stellar/stellar-sdk';

/**
 * Automatic Veil withdrawals: the server sends a withdrawal to a person's linked Veil wallet by itself,
 * but only inside these limits. Anything outside them waits for a person to approve it, as usual.
 *
 * Defaults: at most 500 USDC in one payout, and one automatic payout per 48 hours. Set
 * VEIL_AUTO_PAYOUT_MAX_USDC and VEIL_AUTO_PAYOUT_WINDOW_HOURS to change them. Off unless
 * VEIL_AUTO_PAYOUT_ENABLED=true.
 */

export const veilAutoEnabled = () => process.env.VEIL_AUTO_PAYOUT_ENABLED === 'true';
export const veilAutoMaxUsd = () => Number(process.env.VEIL_AUTO_PAYOUT_MAX_USDC || 500);
export const veilAutoWindowHours = () => Number(process.env.VEIL_AUTO_PAYOUT_WINDOW_HOURS || 48);

export type VeilAutoCheck = { ok: true } | { ok: false; reason: 'disabled' | 'not_veil' | 'over_cap' | 'window_open' };

/**
 * Whether one withdrawal may go out automatically. `lastAutoAt` is when this person's last automatic
 * Veil payout was sent (null if never). The window is per person, so one account can't drain the
 * treasury in pieces.
 */
export function veilAutoCheck(input: { address: string; amountUsd: number; lastAutoAt: Date | null; now?: Date }): VeilAutoCheck {
  if (!veilAutoEnabled()) return { ok: false, reason: 'disabled' };
  if (!StrKey.isValidContract(input.address)) return { ok: false, reason: 'not_veil' };
  if (!(input.amountUsd > 0) || input.amountUsd > veilAutoMaxUsd()) return { ok: false, reason: 'over_cap' };
  const now = input.now ?? new Date();
  if (input.lastAutoAt && now.getTime() - input.lastAutoAt.getTime() < veilAutoWindowHours() * 3600_000) {
    return { ok: false, reason: 'window_open' };
  }
  return { ok: true };
}
