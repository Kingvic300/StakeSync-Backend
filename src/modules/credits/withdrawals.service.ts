import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { PublicKey } from '@solana/web3.js';
import { StrKey } from '@stellar/stellar-sdk';
import { stellarDepositsEnabled } from './stellar-deposits.js';
import { DataSource, In, IsNull, LessThan, QueryFailedError, Repository } from 'typeorm';
import { AppError, notFound } from '../../common/errors.js';
import { toUnits, toUsd, USDC } from '../../common/money.js';
import { AuditService } from '../../core/audit.service.js';
import { SettingsService } from '../../core/settings.service.js';
import { person } from '../challenges/views.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CreditEntry, DepositAccount, PayoutAccount, Withdrawal, type PayoutCurrency, type WithdrawalStatus } from '../payments/entities/payment.entities.js';
import { User } from '../users/entities/user.entities.js';
import { BANK_HOLD_DAYS, CARD_HOLD_DAYS, CreditsService } from './credits.service.js';
import { FxService, sellRateProblem } from './fx.service.js';
import { PayoutsService, SubmitError } from '../payouts/payouts.service.js';
import { klyroAutoCheck } from './klyro-auto.js';
import { PAYSTACK_REVERSAL, PAYSTACK_TRANSFER, paystackEnabled, PaystackService, paystackTransfersEnabled, type ReversalEvent, upstreamStatus } from './paystack.service.js';
import { RubiesService, rubiesEnabled } from './rubies.service.js';
import { plural } from '../../common/plural.js';
import { keysetPage } from '../../common/cursor.js';

/** Starts the note on a withdrawal whose automatic Klyro send didn't reach the network (safe to retry). */
const AUTO_FAILED = 'Automatic Klyro send didn’t go through';

/**
 * USDC payouts go out on Stellar, from the treasury, sent by the team like bank payouts. They're on
 * once Stellar deposits are (STELLAR_DEPOSIT_ACCOUNT); USDC_PAYOUTS_ENABLED=true/false overrides.
 * Naira (bank) payouts work either way.
 */
export const usdcPayoutsEnabled = () => (process.env.USDC_PAYOUTS_ENABLED ? process.env.USDC_PAYOUTS_ENABLED === 'true' : stellarDepositsEnabled());
const KLYRO_ONLY = 'Withdrawals go to your Klyro wallet. Connect your Klyro wallet, then withdraw to it.';
const USDC_OFF = 'USDC withdrawals are coming soon. Withdraw to a Nigerian bank account for now.';

/** Payout accounts a person can keep at once. */
export const MAX_PAYOUT_ACCOUNTS = 3;
const HOUR = 3_600_000;

export interface NewPayoutAccount {
  currency: PayoutCurrency;
  bankCode?: string;
  bankName?: string;
  accountNumber?: string;
  accountName?: string;
  address?: string;
  /** Stellar memo, for exchange deposit addresses that need one. */
  memo?: string;
}

/** A Stellar account address (G…). Contract and muxed addresses can't take a plain USDC payment. */
export function isStellarAddress(a: string) {
  return StrKey.isValidEd25519PublicKey(a);
}

/** An exchange's memo: a number (ID memo) or up to 28 bytes of text. Empty means none. */
export function cleanMemo(m: string | undefined) {
  const memo = (m ?? '').trim();
  if (!memo) return null;
  if (/^\d{1,19}$/.test(memo) && BigInt(memo) <= 18446744073709551615n) return memo;
  return Buffer.byteLength(memo) <= 28 && /^[\x20-\x7e]+$/.test(memo) ? memo : undefined;
}

/** Kobo for NGN at `ngnPerCredit`, or USDC base units 1:1. Rounds down, so we never send more than the credits are worth. */
export function payoutFor(credits: bigint, currency: PayoutCurrency, ngnPerCredit: number | null) {
  if (currency === 'USDC') return { rate: '1', payoutMinor: credits };
  if (!ngnPerCredit || !Number.isFinite(ngnPerCredit) || ngnPerCredit <= 0) return null;
  const koboPerCredit = BigInt(Math.round(ngnPerCredit * 100));
  return { rate: ngnPerCredit.toFixed(2), payoutMinor: (credits * koboPerCredit) / USDC };
}

/**
 * The withdrawal fee in credit units: `feeBps` of the amount, at least `feeMinUsd`, never more than
 * the amount itself. It's taken from what's withdrawn; the rest is paid out.
 */
export function withdrawalFee(credits: bigint, feeBps: number, feeMinUsd: number) {
  const pct = (credits * BigInt(Math.max(0, Math.round(feeBps)))) / 10_000n;
  const min = toUnits(Math.max(0, feeMinUsd));
  const fee = pct > min ? pct : min;
  return fee > credits ? credits : fee;
}

/** A wallet address: valid base58, and on the curve (program-derived addresses can't hold a wallet's USDC). */
export function isSolanaAddress(a: string) {
  try {
    const key = new PublicKey(a);
    return key.toBase58() === a && PublicKey.isOnCurve(key.toBytes());
  } catch {
    return false;
  }
}

/**
 * Cashing out bought credits. Processed by hand for now: an admin approves, sends the money from
 * the bank (Rubies) or the treasury wallet, then marks the request paid with the reference.
 * Credits leave the balance as soon as the request is made, under the same per-person lock that
 * staking uses, so the same credits can't be staked and withdrawn at once.
 */
/** A Paystack transfer reference: unique per withdrawal and attempt, so a retried request never pays twice. */
export const transferReference = (id: string, attempt: number) => `wd_${id.replace(/-/g, '')}_${attempt}`;

@Injectable()
export class WithdrawalsService {
  private readonly log = new Logger('Withdrawals');

  constructor(
    @InjectRepository(Withdrawal) private readonly withdrawals: Repository<Withdrawal>,
    @InjectRepository(PayoutAccount) private readonly accounts: Repository<PayoutAccount>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly credits: CreditsService,
    private readonly rubies: RubiesService,
    private readonly paystack: PaystackService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly data: DataSource,
    private readonly fx: FxService,
    private readonly payouts: PayoutsService,
  ) {}

  // ---------- members ----------

  /** Everything the withdraw sheet needs. */
  async overview(userId: string) {
    const [funds, rates, limits, accounts, recent] = await Promise.all([
      this.credits.withdrawable(userId),
      this.settings.rates(),
      this.settings.withdrawalLimits(),
      this.accounts.find({ where: { userId, removedAt: IsNull() }, order: { createdAt: 'ASC' } }),
      this.withdrawals.find({ where: { userId }, order: { createdAt: 'DESC' }, take: 20 }),
    ]);
    return {
      cashable: toUsd(funds.cashable),
      /** Bought credits still waiting out the hold after a card or bank payment, and when the last of them frees up. */
      held: toUsd(funds.held),
      heldUntil: funds.heldUntil?.toISOString() ?? null,
      hold: { cardDays: CARD_HOLD_DAYS, bankDays: BANK_HOLD_DAYS },
      fee: { bps: limits.feeBps, minUsd: limits.feeMinUsd },
      rates: { NGN: rates.ngnPerCreditSell, USDC: 1 },
      /** Payout types open right now. */
      currencies: usdcPayoutsEnabled() ? ['USDC'] : [],
      limits: { minUsd: limits.minUsd, dailyMaxUsd: limits.dailyMaxUsd, cooldownHours: limits.cooldownHours },
      accounts: accounts.map((a) => this.accountView(a, limits.cooldownHours)),
      withdrawals: recent.map((w) => this.memberView(w)),
    };
  }

  async addAccount(userId: string, dto: NewPayoutAccount) {
    const user = await this.users.findOneByOrFail({ id: userId });
    if (user.status !== 'active') throw new AppError('account_restricted', 'Your account is under review, so payout details can’t be changed right now.', HttpStatus.FORBIDDEN);
    const count = await this.accounts.countBy({ userId, removedAt: IsNull() });
    if (count >= MAX_PAYOUT_ACCOUNTS) throw new AppError('too_many_accounts', `You can keep up to ${MAX_PAYOUT_ACCOUNTS} payout accounts. Remove one first.`);
    let row: Partial<PayoutAccount>;
    // Withdrawals go only to the Klyro wallet linked to this account.
    if (dto.currency !== 'USDC') throw new AppError('klyro_only', KLYRO_ONLY, HttpStatus.FORBIDDEN);
    if (!usdcPayoutsEnabled()) throw new AppError('usdc_off', USDC_OFF, HttpStatus.FORBIDDEN);
    const address = (dto.address ?? '').trim();
    if (!StrKey.isValidContract(address) && !StrKey.isValidEd25519PublicKey(address)) throw new AppError('klyro_only', KLYRO_ONLY, HttpStatus.FORBIDDEN);
    // Only a wallet this person linked can take a withdrawal, so a mistyped address can't be paid to.
    const linked = await this.data.getRepository(DepositAccount).findOneBy({ userId, provider: 'klyro', address });
    if (!linked) throw new AppError('invalid_address', 'That wallet isn’t linked to your account. Tap Connect my Klyro wallet to link it.');
    row = { currency: 'USDC', address, memo: null };
    const saved = await this.accounts.save(this.accounts.create({ ...row, userId }));
    const limits = await this.settings.withdrawalLimits();
    await this.notifications.notify(userId, {
      kind: 'activity',
      title: 'New payout details added',
      body: `Withdrawals to them open in ${plural(limits.cooldownHours, 'hour')}. If this wasn’t you, change your password and contact support now.`,
      href: '/wallet',
      dedupeKey: `payout-account:${saved.id}`,
    });
    return this.accountView(saved, limits.cooldownHours);
  }

  async removeAccount(userId: string, id: string) {
    const res = await this.accounts.update({ id, userId, removedAt: IsNull() }, { removedAt: new Date() });
    if (!res.affected) throw notFound('payout account');
  }

  async request(userId: string, accountId: string, amountUsd: number) {
    const user = await this.users.findOneByOrFail({ id: userId });
    if (!user.emailVerifiedAt) throw new AppError('email_unverified', 'Confirm your email first, then withdraw.', HttpStatus.FORBIDDEN);
    if (user.status !== 'active') throw new AppError('account_restricted', 'Your account is under review, so withdrawals are paused.', HttpStatus.FORBIDDEN);
    const account = await this.accounts.findOneBy({ id: accountId, userId, removedAt: IsNull() });
    if (!account) throw notFound('payout account');
    if (account.currency !== 'USDC' || !(StrKey.isValidContract(account.address ?? '') || StrKey.isValidEd25519PublicKey(account.address ?? ''))) throw new AppError('klyro_only', KLYRO_ONLY, HttpStatus.FORBIDDEN);

    const [limits, rates] = await Promise.all([this.settings.withdrawalLimits(), this.settings.rates()]);
    const opensAt = new Date(account.createdAt.getTime() + limits.cooldownHours * HOUR);
    if (opensAt > new Date()) {
      throw new AppError('payout_cooldown', `New payout details are held for ${plural(limits.cooldownHours, 'hour')} to keep your money safe. You can withdraw to this account from ${opensAt.toUTCString().slice(0, 22)} UTC.`, HttpStatus.FORBIDDEN, {
        opensAt: opensAt.toISOString(),
      });
    }
    const credits = toUnits(amountUsd);
    if (credits < toUnits(limits.minUsd)) throw new AppError('below_minimum', `The smallest withdrawal is ${limits.minUsd * 10} credits.`);
    if (account.currency === 'USDC' && !usdcPayoutsEnabled()) throw new AppError('usdc_off', USDC_OFF, HttpStatus.FORBIDDEN);
    const fee = withdrawalFee(credits, limits.feeBps, limits.feeMinUsd);
    const payout = payoutFor(credits - fee, account.currency, rates.ngnPerCreditSell);
    if (!payout) throw new AppError('rates_unset', 'Naira withdrawals are being set up. Try USDC, or try again later.', HttpStatus.SERVICE_UNAVAILABLE);
    if (payout.payoutMinor <= 0n) throw new AppError('below_minimum', 'That amount is too small to send after the fee.');
    const approvalsNeeded = credits >= toUnits(limits.dualApprovalUsd) ? 2 : 1;

    const w = await this.data.transaction(async (m) => {
      // Same lock as staking: one money move per person at a time.
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`credits:${userId}`]);
      const since = new Date(Date.now() - 24 * HOUR);
      const r = await m
        .createQueryBuilder(Withdrawal, 'w')
        .select('COALESCE(SUM(w.credits), 0)', 'sum')
        .where('w.user_id = :userId AND w.created_at > :since AND w.status NOT IN (:...gone)', { userId, since, gone: ['rejected', 'cancelled', 'reversed'] })
        .getRawOne<{ sum: string }>();
      const today = BigInt(r?.sum ?? '0');
      const max = toUnits(limits.dailyMaxUsd);
      if (today + credits > max) {
        const left = max > today ? max - today : 0n;
        throw new AppError('daily_limit', `You can withdraw up to $${limits.dailyMaxUsd} a day. You have $${toUsd(left).toFixed(2)} left today.`);
      }
      const funds = await this.credits.withdrawable(userId, m);
      if (funds.cashable < credits) {
        const hold =
          funds.held > 0n && funds.heldUntil
            ? ` $${toUsd(funds.held).toFixed(2)} you bought recently is on hold until ${funds.heldUntil.toUTCString().slice(0, 16)}: card payments wait ${CARD_HOLD_DAYS} days and bank transfers ${BANK_HOLD_DAYS}.`
            : '';
        throw new AppError('insufficient_credits', `You can withdraw $${toUsd(funds.cashable).toFixed(2)}. Only bought credits and what you win with them can be withdrawn.${hold}`, HttpStatus.PAYMENT_REQUIRED, {
          cashable: toUsd(funds.cashable),
          held: toUsd(funds.held),
          heldUntil: funds.heldUntil?.toISOString() ?? null,
        });
      }
      const row = await m.save(
        m.create(Withdrawal, {
          userId,
          accountId: account.id,
          currency: account.currency,
          credits,
          rate: payout.rate,
          fee,
          payoutMinor: payout.payoutMinor,
          destination: { bankCode: account.bankCode, bankName: account.bankName, accountNumber: account.accountNumber, accountName: account.accountName, address: account.address, memo: account.memo },
          approvalsNeeded,
        }),
      );
      await m.createQueryBuilder().insert().into(CreditEntry).values({ userId, challengeId: null, kind: 'cashout', bucket: 'bought', amount: -credits, ref: `cashout:${row.id}` }).execute();
      return row;
    });

    // A withdrawal to a contract wallet (Klyro) inside the automatic limits goes out now, with no admin
    // approval. Klyro wallets are contracts too (C...). Anything else waits in the approval queue.
    if (account.currency === 'USDC' && account.address) {
      const lastAuto = await this.withdrawals.findOne({ where: { userId, currency: 'USDC', status: 'paid', decidedById: IsNull() }, order: { paidAt: 'DESC' } });
      const check = klyroAutoCheck({ address: account.address, amountUsd: Number(payout.payoutMinor) / 1e6, lastAutoAt: lastAuto?.paidAt ?? null });
      if (check.ok) {
        await this.sendKlyroAutomatically(w.id, payout.payoutMinor, account.address);
        return this.memberView(await this.withdrawals.findOneByOrFail({ id: w.id }));
      }
    }
    return this.memberView(w);
  }

  /**
   * Sends an automatic Klyro withdrawal. A send that didn't reach the network goes back to the approval queue.
   * One that may have reached it stays in 'sending', for someone to check on Stellar, never resent blind.
   */
  private async sendKlyroAutomatically(id: string, units: bigint, to: string) {
    // Claim it first, so the request and the sweep below can never both send the same withdrawal.
    const claimed = await this.withdrawals.update({ id, status: 'requested' }, { status: 'sending', note: 'Sending automatically to your Klyro wallet.' });
    if (!claimed.affected) return;
    try {
      const hash = await this.payouts.sendKlyroAuto(to, units, id);
      await this.withdrawals.update({ id, status: 'sending' }, { status: 'paid', payoutRef: hash, paidAt: new Date(), note: null });
      await this.audit.log(null, 'Sent withdrawal to Klyro automatically', `${to.slice(0, 8)}…${to.slice(-4)}`, `Withdrawal ${id}`, { withdrawalId: id, stellarHash: hash });
    } catch (e) {
      if (e instanceof SubmitError && e.sent) {
        await this.withdrawals.update({ id, status: 'sending' }, { note: `Automatic Klyro send may have gone through (${e.hash ?? 'no hash'}). Check Stellar before doing anything else.` });
        this.log.error(`automatic Klyro withdrawal ${id} needs checking: ${e.message}`);
        return;
      }
      const reason = e instanceof Error ? e.message : String(e);
      await this.withdrawals.update({ id, status: 'sending' }, { status: 'requested', note: `${AUTO_FAILED} (${reason}). An admin can approve it, or it's tried again every 10 minutes.` });
      this.log.warn(`automatic Klyro withdrawal ${id} not sent: ${reason}`);
    }
  }

  /** Only while nobody has approved it yet. */
  async cancel(userId: string, id: string) {
    await this.close(id, 'cancelled', null, 'Cancelled by the member', userId);
  }

  /**
   * The name on a bank account: Paystack's resolve when Paystack is on, else Rubies' name enquiry.
   * false: the bank says there's no such account. null: couldn't check (kept unverified for the admin).
   */
  private async lookUpName(accountNumber: string, bankCode: string): Promise<string | false | null> {
    if (paystackEnabled()) {
      try {
        const r = await this.paystack.call<{ account_name?: string }>(`/bank/resolve?account_number=${accountNumber}&bank_code=${encodeURIComponent(bankCode)}`);
        return r.account_name?.trim() || null;
      } catch (e) {
        // Paystack answers 422 (or 400) when the account doesn't exist. Anything else, such as a bad
        // key or an outage, means we couldn't ask: keep the name the member typed, unverified.
        const upstream = upstreamStatus(e);
        if (upstream === 422 || upstream === 400) return false;
        this.log.warn(`Paystack name check failed: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    }
    if (rubiesEnabled()) return (await this.rubies.nameEnquiry(accountNumber, bankCode)) ?? false;
    return null;
  }

  // ---------- admins ----------

  /**
   * Sends an approved naira withdrawal through Paystack Transfers. The withdrawal moves to 'sending';
   * Paystack's webhook (or the check below) marks it paid, or puts it back to approved if it failed.
   */
  async send(adminId: string, id: string) {
    if (!paystackTransfersEnabled()) throw new AppError('transfers_off', 'Automatic payouts aren’t switched on. Send it from your bank and mark it paid.', HttpStatus.FORBIDDEN);
    const w = await this.withdrawals.findOneBy({ id });
    if (!w) throw notFound('withdrawal');
    if (w.currency !== 'NGN') throw new AppError('not_naira', 'Only naira withdrawals go through Paystack.');
    if (w.status !== 'approved') throw new AppError('not_approved', 'Only an approved withdrawal can be sent.', HttpStatus.CONFLICT);
    const account = await this.accounts.findOneByOrFail({ id: w.accountId });
    let recipient = account.recipientCode;
    if (!recipient) {
      const d = w.destination;
      const r = await this.paystack.call<{ recipient_code: string }>('/transferrecipient', {
        method: 'POST',
        body: JSON.stringify({ type: 'nuban', name: d.accountName, account_number: d.accountNumber, bank_code: d.bankCode, currency: 'NGN' }),
      });
      recipient = r.recipient_code;
      await this.accounts.update({ id: account.id }, { recipientCode: recipient });
    }
    const attempt = w.transferAttempts + 1;
    const reference = transferReference(w.id, attempt);
    // Claim it first: only one admin's click starts a transfer.
    const claimed = await this.withdrawals.update(
      { id, status: 'approved', transferAttempts: w.transferAttempts },
      { status: 'sending', transferAttempts: attempt, payoutRef: reference, decidedById: adminId, note: null },
    );
    if (!claimed.affected) throw new AppError('already_decided', 'This withdrawal isn’t waiting to be sent. Refresh and check.', HttpStatus.CONFLICT);
    let status: string;
    try {
      const t = await this.paystack.call<{ status: string }>('/transfer', {
        method: 'POST',
        body: JSON.stringify({ source: 'balance', amount: Number(w.payoutMinor), recipient, reference, currency: 'NGN', reason: 'Stake-Sync withdrawal' }),
      });
      status = t.status;
    } catch (e) {
      // Paystack may or may not have taken it: ask it rather than guess.
      this.log.warn(`transfer ${reference}: ${e instanceof Error ? e.message : String(e)}`);
      await this.checkTransfer(reference).catch(() => undefined);
      throw e;
    }
    await this.audit.log(adminId, 'Sent withdrawal with Paystack', w.userId, `${this.amountText(w)} to ${this.destinationText(w)}`, { withdrawalId: id, reference });
    if (status === 'otp') {
      throw new AppError('transfer_otp', 'Paystack wants an OTP for this transfer. Turn off OTP for transfers in your Paystack settings, then check it again.', HttpStatus.CONFLICT);
    }
    if (status === 'success' || status === 'failed' || status === 'reversed') await this.checkTransfer(reference);
    return { status: (await this.withdrawals.findOneByOrFail({ id })).status };
  }

  @OnEvent(PAYSTACK_TRANSFER, { suppressErrors: false })
  async onTransfer({ reference }: { reference: string }) {
    await this.checkTransfer(reference);
  }

  /** Reads a transfer back from Paystack and settles the withdrawal it belongs to. Safe to repeat. */
  async checkTransfer(reference: string) {
    const w = await this.withdrawals.findOneBy({ payoutRef: reference, currency: 'NGN', status: In(['sending', 'paid']) });
    if (!w) return;
    let t: { status: string; reference: string; amount: number };
    try {
      t = await this.paystack.call<{ status: string; reference: string; amount: number }>(`/transfer/verify/${encodeURIComponent(reference)}`);
    } catch (e) {
      // Paystack has no transfer with this reference: it never started, so it can be tried again.
      if (upstreamStatus(e) === 404) t = { status: 'failed', reference, amount: 0 };
      else throw e;
    }
    if (t.reference !== reference) return;
    if (w.status === 'paid') {
      // Already paid: only a reversal changes anything. The bank sent the money back to our Paystack balance.
      if (t.status === 'reversed') await this.reversed(w, reference);
      return;
    }
    if (t.status === 'success') {
      if (BigInt(t.amount) !== w.payoutMinor) this.log.error(`transfer ${reference}: sent ${t.amount} kobo, expected ${w.payoutMinor}`);
      const res = await this.withdrawals.update({ id: w.id, status: 'sending' }, { status: 'paid', paidAt: new Date() });
      if (res.affected) {
        await this.notifications.notify(w.userId, {
          kind: 'reward',
          title: `${this.amountText(w)} sent`,
          body: `Your withdrawal of $${toUsd(w.credits).toFixed(2)} in credits went to ${this.destinationText(w)}. Reference: ${reference}.`,
          href: '/wallet',
          dedupeKey: `withdrawal-paid:${w.id}`,
        });
      }
    } else if (t.status === 'failed' || t.status === 'reversed' || t.status === 'abandoned') {
      // Back to approved: an admin can try again, or reject it (which returns the credits).
      await this.withdrawals.update({ id: w.id, status: 'sending' }, { status: 'approved', payoutRef: null, note: `Paystack transfer ${t.status}. Try again or reject it.` });
      await this.audit.log(null, 'Paystack transfer failed', w.userId, `${this.amountText(w)} to ${this.destinationText(w)}: ${t.status}`, { withdrawalId: w.id, reference });
    }
  }

  /**
   * A transfer Paystack had reported as paid came back (a closed or wrong account, say). The money is in
   * our Paystack balance again, so the credits go back to the person, in one transaction.
   */
  private async reversed(w: Withdrawal, reference: string) {
    const done = await this.data.transaction(async (m) => {
      const res = await m.update(Withdrawal, { id: w.id, status: 'paid' }, { status: 'reversed', note: 'The bank sent the transfer back.' });
      if (!res.affected) return false;
      await m.createQueryBuilder().insert().into(CreditEntry).values({ userId: w.userId, challengeId: null, kind: 'cashout_back', bucket: 'bought', amount: w.credits, ref: `cashout_back:${w.id}` }).orIgnore().execute();
      return true;
    });
    if (!done) return;
    await this.audit.log(null, 'Paystack transfer reversed', w.userId, `${this.amountText(w)} to ${this.destinationText(w)} came back after it was paid; credits returned`, { withdrawalId: w.id, reference });
    await this.notifications.notify(w.userId, {
      kind: 'problem',
      title: 'Your withdrawal came back',
      body: `The bank returned the ${this.amountText(w)} sent to ${this.destinationText(w)}. The $${toUsd(w.credits).toFixed(2)} in credits is back in your balance. Check the account details, then withdraw again.`,
      href: '/wallet',
      dedupeKey: `withdrawal-reversed:${w.id}`,
    });
  }

  /** A payment was charged back or refunded: cancel the person's withdrawals nobody has started sending. */
  @OnEvent(PAYSTACK_REVERSAL, { suppressErrors: false })
  async onReversal({ userId, reference }: ReversalEvent) {
    const open = await this.withdrawals.find({ where: { userId, status: In(['requested', 'approved']) } });
    for (const w of open) {
      await this.close(w.id, 'cancelled', null, `Cancelled: payment ${reference} was reversed`).catch((e: unknown) =>
        this.log.warn(`cancel ${w.id} after reversal: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
  }

  /**
   * Sends Klyro withdrawals still waiting in the queue that could go out automatically: ones asked for
   * while automatic payouts were off, and ones whose automatic send didn't reach the network (retried
   * every 10 minutes, so a fixed signer or a topped-up treasury lets them through). Skips any an admin
   * has started approving, and anything else with a note. A send that may have gone out stays in
   * 'sending' and is never picked up here.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async sweepKlyroAuto() {
    if (process.env.SCHEDULED_JOBS === 'false') return;
    const waiting = await this.withdrawals
      .createQueryBuilder('w')
      .where("w.status = 'requested' AND w.currency = 'USDC' AND w.approvals = '[]'::jsonb")
      .andWhere('w.created_at < :before', { before: new Date(Date.now() - 60_000) })
      .andWhere(`(w.note IS NULL OR (w.note LIKE :failed AND w.updated_at < :retryBefore))`, {
        failed: `${AUTO_FAILED}%`,
        retryBefore: new Date(Date.now() - 10 * 60_000),
      })
      .orderBy('w.created_at', 'ASC')
      .take(20)
      .getMany();
    for (const w of waiting) {
      const to = w.destination.address;
      if (!to) continue;
      const lastAuto = await this.withdrawals.findOne({ where: { userId: w.userId, currency: 'USDC', status: 'paid', decidedById: IsNull() }, order: { paidAt: 'DESC' } });
      if (!klyroAutoCheck({ address: to, amountUsd: Number(w.payoutMinor) / 1e6, lastAutoAt: lastAuto?.paidAt ?? null }).ok) continue;
      await this.sendKlyroAutomatically(w.id, w.payoutMinor, to).catch((e: unknown) => this.log.warn(`sweep Klyro ${w.id}: ${e instanceof Error ? e.message : String(e)}`));
    }
  }

  /** Catches transfers whose webhook never came. */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async reconcileTransfers() {
    if (!paystackTransfersEnabled() || process.env.SCHEDULED_JOBS === 'false') return;
    const stuck = await this.withdrawals.find({ where: { status: 'sending', currency: 'NGN', updatedAt: LessThan(new Date(Date.now() - 5 * 60_000)) }, take: 50 });
    for (const w of stuck) {
      await this.checkTransfer(w.payoutRef!).catch((e) => this.log.warn(`reconcile ${w.payoutRef}: ${e instanceof Error ? e.message : String(e)}`));
    }
  }

  async list(status: WithdrawalStatus | 'open' | 'all', opts: { cursor?: string; limit?: unknown } = {}) {
    const q = this.withdrawals.createQueryBuilder('w').where('TRUE');
    if (status !== 'all') q.andWhere('w.status IN (:...statuses)', { statuses: status === 'open' ? ['requested', 'approved', 'sending'] : [status] });
    const { rows, next } = await keysetPage(q, { key: 'w.created_at', id: 'w.id', dir: status === 'open' ? 'ASC' : 'DESC', ...opts });
    const ids = [...new Set(rows.flatMap((r) => [r.userId, ...r.approvals, ...(r.decidedById ? [r.decidedById] : [])]))];
    const users = ids.length ? await this.users.findBy({ id: In(ids) }) : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    const limits = await this.settings.withdrawalLimits();
    const accounts = rows.length ? await this.accounts.findBy({ id: In([...new Set(rows.map((r) => r.accountId))]) }) : [];
    const accountById = new Map(accounts.map((a) => [a.id, a]));
    const items = await Promise.all(
      rows.map(async (w) => {
        const u = byId.get(w.userId);
        const a = accountById.get(w.accountId);
        return {
          ...this.memberView(w),
          userId: w.userId,
          /** The admin sees every note (why it was cancelled or reversed), not only rejections. */
          note: w.note,
          /** Full details, so the admin can send the money. */
          destination: w.destination,
          user: u ? { ...person(u), email: u.email, status: u.status } : null,
          cashableNow: toUsd(await this.credits.cashable(w.userId)),
          accountAgeHours: a ? Math.floor((Date.now() - a.createdAt.getTime()) / HOUR) : null,
          nameVerified: a?.nameVerified ?? false,
          approvedBy: w.approvals.map((id) => byId.get(id)?.name ?? id),
          approverIds: w.approvals,
          approvalsNeeded: w.approvalsNeeded,
          decidedBy: w.decidedById ? (byId.get(w.decidedById)?.name ?? null) : null,
          dualApprovalUsd: limits.dualApprovalUsd,
        };
      }),
    );
    return { items, next };
  }

  /** Adds this admin's approval. The request is approved once it has as many as it needs. */
  async approve(adminId: string, id: string) {
    const w = await this.withdrawals.findOneBy({ id });
    if (!w) throw notFound('withdrawal');
    if (w.userId === adminId) throw new AppError('own_withdrawal', 'Another admin has to approve your own withdrawal.', HttpStatus.FORBIDDEN);
    if (w.status !== 'requested') throw new AppError('already_decided', 'This withdrawal was already decided.', HttpStatus.CONFLICT);
    if (w.approvals.includes(adminId)) throw new AppError('already_approved', 'You already approved this. A second admin has to approve it too.', HttpStatus.CONFLICT);
    const approvals = [...w.approvals, adminId];
    const done = approvals.length >= w.approvalsNeeded;
    // Conditional on the approvals we read, so two admins clicking at once can't both count as "second".
    const res = await this.withdrawals
      .createQueryBuilder()
      .update(Withdrawal)
      .set({ approvals, ...(done ? { status: 'approved' as const, decidedById: adminId } : {}) })
      .where('id = :id AND status = :status AND approvals = CAST(:prev AS jsonb)', { id, status: 'requested', prev: JSON.stringify(w.approvals) })
      .execute();
    if (!res.affected) throw new AppError('already_decided', 'Another admin just acted on this withdrawal. Refresh and check.', HttpStatus.CONFLICT);
    await this.audit.log(adminId, done ? 'Approved withdrawal' : 'First approval on withdrawal', w.userId, `${this.amountText(w)} to ${this.destinationText(w)}`, { withdrawalId: id });
    return { status: done ? 'approved' : 'requested', approvals: approvals.length, approvalsNeeded: w.approvalsNeeded };
  }

  /** After the money left the bank or the treasury wallet. `reference` is the bank reference or Stellar transaction hash. */
  async markPaid(adminId: string, id: string, reference: string) {
    const ref = reference.trim();
    const w = await this.withdrawals.findOneBy({ id });
    if (!w) throw notFound('withdrawal');
    if (w.status !== 'approved') throw new AppError('not_approved', 'Only an approved withdrawal can be marked paid.', HttpStatus.CONFLICT);
    try {
      const res = await this.withdrawals.update({ id, status: 'approved' }, { status: 'paid', payoutRef: ref, paidAt: new Date(), decidedById: adminId });
      if (!res.affected) throw new AppError('already_decided', 'Another admin just acted on this withdrawal. Refresh and check.', HttpStatus.CONFLICT);
    } catch (e) {
      if (e instanceof QueryFailedError && /UQ_withdrawals_payout_ref/.test(e.message)) {
        throw new AppError('reference_used', 'That reference already closed another withdrawal. Check you copied the right one.', HttpStatus.CONFLICT);
      }
      throw e;
    }
    await this.audit.log(adminId, 'Paid withdrawal', w.userId, `${this.amountText(w)} to ${this.destinationText(w)}`, { withdrawalId: id, reference: ref });
    await this.notifications.notify(w.userId, {
      kind: 'reward',
      title: `${this.amountText(w)} sent`,
      body: `Your withdrawal of $${toUsd(w.credits).toFixed(2)} in credits went to ${this.destinationText(w)}. Reference: ${ref}.`,
      href: '/wallet',
      dedupeKey: `withdrawal-paid:${id}`,
    });
  }

  /** Refuses a request that hasn't been paid. The credits go back to the person. */
  async reject(adminId: string, id: string, note: string) {
    const w = await this.close(id, 'rejected', adminId, note.trim());
    await this.audit.log(adminId, 'Rejected withdrawal', w.userId, note.trim(), { withdrawalId: id, credits: toUsd(w.credits) });
    await this.notifications.notify(w.userId, {
      kind: 'problem',
      title: 'Your withdrawal wasn’t sent',
      body: `${note.trim()} The $${toUsd(w.credits).toFixed(2)} in credits is back in your balance.`,
      href: '/wallet',
      dedupeKey: `withdrawal-rejected:${id}`,
    });
  }

  /** Moves an unpaid request to a final state and puts the credits back, in one transaction. */
  /** `memberId` set: the member cancelling their own, allowed only before any admin approved it. */
  private async close(id: string, status: 'rejected' | 'cancelled', adminId: string | null, note: string, memberId?: string) {
    return this.data.transaction(async (m) => {
      const w = await m.findOne(Withdrawal, { where: { id, ...(memberId ? { userId: memberId } : {}) }, lock: { mode: 'pessimistic_write' } });
      if (!w) throw notFound('withdrawal');
      const stillOpen = memberId ? w.status === 'requested' && w.approvals.length === 0 : w.status === 'requested' || w.status === 'approved';
      if (!stillOpen) {
        throw new AppError('already_decided', status === 'cancelled' ? 'An admin is already processing this withdrawal, so it can’t be cancelled.' : 'This withdrawal was already decided.', HttpStatus.CONFLICT);
      }
      await m.update(Withdrawal, { id }, { status, note: note.slice(0, 300), decidedById: adminId });
      await m.createQueryBuilder().insert().into(CreditEntry).values({ userId: w.userId, challengeId: null, kind: 'cashout_back', bucket: 'bought', amount: w.credits, ref: `cashout_back:${id}` }).orIgnore().execute();
      return w;
    });
  }

  // ---------- views ----------

  private amountText(w: Withdrawal) {
    const major = Number(w.payoutMinor) / (w.currency === 'NGN' ? 100 : Number(USDC));
    return w.currency === 'NGN' ? `₦${major.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `${major.toFixed(2)} USDC`;
  }

  private destinationText(w: Withdrawal) {
    const d = w.destination;
    return w.currency === 'NGN' ? `${d.bankName} ••••${(d.accountNumber ?? '').slice(-4)}` : `${(d.address ?? '').slice(0, 4)}…${(d.address ?? '').slice(-4)}${d.memo ? ` (memo ${d.memo})` : ''}`;
  }

  private accountView(a: PayoutAccount, cooldownHours: number) {
    const opensAt = new Date(a.createdAt.getTime() + cooldownHours * HOUR);
    return {
      id: a.id,
      currency: a.currency,
      label: a.currency === 'NGN' ? `${a.bankName} ••••${(a.accountNumber ?? '').slice(-4)}` : `${(a.address ?? '').slice(0, 4)}…${(a.address ?? '').slice(-4)}${a.memo ? ` · memo ${a.memo}` : ''}`,
      accountName: a.accountName,
      nameVerified: a.nameVerified,
      opensAt: opensAt > new Date() ? opensAt.toISOString() : null,
    };
  }

  private memberView(w: Withdrawal) {
    return {
      id: w.id,
      createdAt: w.createdAt.toISOString(),
      status: w.status,
      currency: w.currency,
      credits: toUsd(w.credits),
      fee: toUsd(w.fee ?? 0n),
      rate: Number(w.rate),
      amount: this.amountText(w),
      to: this.destinationText(w),
      note: w.status === 'rejected' ? w.note : null,
      reference: w.payoutRef,
      paidAt: w.paidAt?.toISOString() ?? null,
    };
  }
}
