import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { PublicKey } from '@solana/web3.js';
import { In, IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { randomCode } from '../../common/crypto.js';
import { AppError, conflict, forbidden, notFound } from '../../common/errors.js';
import { Events, type MoneyEvent } from '../../common/events.js';
import { toUnits, toUsd, USDC } from '../../common/money.js';
import { AuditService } from '../../core/audit.service.js';
import { CryptoService } from '../../core/crypto.service.js';
import { SettingsService } from '../../core/settings.service.js';
import { ChallengesService } from '../challenges/challenges.service.js';
import { Challenge, Participant } from '../challenges/entities/challenge.entities.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { OrgMember } from '../organizations/entities/organization.entities.js';
import { User, Wallet } from '../users/entities/user.entities.js';
import { ChainWorkerService } from './chain-worker.service.js';
import { FiatDeposit, LedgerEntry, PayoutAccount, SponsorContribution, Withdrawal, type LedgerKind } from './entities/payment.entities.js';
import { CURRENCIES, FxService, type Currency } from './fx.service.js';
import { PaystackService } from './paystack.service.js';
import { chainFailure } from './solana/chain-errors.js';
import { ManagedWalletService } from './solana/managed-wallet.service.js';
import { SolanaService } from './solana/solana.service.js';

const KIND_LABEL: Record<LedgerKind, string> = {
  stake_deposited: 'Stake deposited',
  stake_returned: 'Stake returned',
  reward_claimed: 'Reward claimed',
  refund: 'Stake refunded',
  sponsored: 'Sponsored',
  sponsorship_reclaimed: 'Sponsorship returned',
  penalty: 'Penalty',
  deposit: 'Money added',
  withdrawal: 'Cashed out',
};

@Injectable()
export class PaymentsService {
  private readonly log = new Logger('Payments');
  private readonly appUrl: string;
  private readonly holdHours: number;
  private readonly dailyLimitUsd: number;

  constructor(
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Wallet) private readonly wallets: Repository<Wallet>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(LedgerEntry) private readonly ledger: Repository<LedgerEntry>,
    @InjectRepository(SponsorContribution) private readonly sponsors: Repository<SponsorContribution>,
    @InjectRepository(FiatDeposit) private readonly deposits: Repository<FiatDeposit>,
    @InjectRepository(PayoutAccount) private readonly payouts: Repository<PayoutAccount>,
    @InjectRepository(Withdrawal) private readonly withdrawals: Repository<Withdrawal>,
    @InjectRepository(OrgMember) private readonly members: Repository<OrgMember>,
    private readonly solana: SolanaService,
    private readonly managed: ManagedWalletService,
    private readonly worker: ChainWorkerService,
    private readonly challengesService: ChallengesService,
    private readonly paystack: PaystackService,
    private readonly fx: FxService,
    private readonly crypto: CryptoService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
    config: ConfigService,
  ) {
    this.appUrl = config.get('appUrl')!;
    this.holdHours = config.get<number>('paystack.payoutHoldHours') ?? 24;
    this.dailyLimitUsd = config.get<number>('paystack.dailyWithdrawLimitUsd') ?? 2000;
  }

  // ---------- wallet (PRD §16, §18) ----------

  /** Separate buckets, as PRD §18 requires: available, locked stakes, claimable, forfeited. */
  async summary(userId: string) {
    const wallets = await this.wallets.find({ where: { userId }, order: { primary: 'DESC', createdAt: 'ASC' } });
    const balances = await Promise.all(wallets.map(async (w) => ({ w, usdc: await this.solana.usdcBalance(new PublicKey(w.address)).catch(() => null) })));
    const parts = await this.participants.find({ where: { userId, status: Not('pending') }, relations: { challenge: true } });
    const locked = parts.filter((p) => p.status === 'active' && !p.settled).reduce((s, p) => s + p.stake, 0n);
    const claimable = parts.filter((p) => !p.claimed && p.claimable > 0n).reduce((s, p) => s + p.claimable, 0n);
    const forfeited = parts.filter((p) => p.settled).reduce((s, p) => s + (p.completed ? p.penalty : p.stake), 0n);
    const rewards = await this.ledger.createQueryBuilder('l').select('COALESCE(SUM(l.amount), 0)', 'sum').where("l.user_id = :userId AND l.kind = 'reward_claimed'", { userId }).getRawOne<{ sum: string }>();
    const available = balances.reduce((s, b) => s + (b.usdc ?? 0n), 0n);
    const primary = wallets.find((w) => w.primary) ?? wallets[0];
    return {
      address: primary ? `${primary.address.slice(0, 4)}…${primary.address.slice(-4)}` : null,
      available: toUsd(available),
      locked: toUsd(locked),
      claimable: toUsd(claimable),
      forfeited: toUsd(forfeited),
      lifetimeRewards: toUsd(BigInt(rewards?.sum ?? '0')),
      wallets: balances.map(({ w, usdc }) => ({ address: w.address, kind: w.kind, primary: w.primary, usdc: usdc === null ? null : toUsd(usdc) })),
      claims: parts
        .filter((p) => !p.claimed && p.claimable > 0n)
        .map((p) => ({
          challengeId: p.challenge!.slug,
          title: p.challenge!.title,
          amount: toUsd(p.claimable),
          kind: p.challenge!.status === 'cancelled' ? 'refund' : 'claim',
          automatic: p.walletKind === 'managed',
        })),
      localCurrency: this.paystack.enabled,
    };
  }

  async history(userId: string, before?: string) {
    const rows = await this.ledger.find({
      where: { userId, ...(before ? { createdAt: LessThan(new Date(before)) } : {}) },
      order: { createdAt: 'DESC' },
      take: 100,
    });
    const cs = rows.length ? await this.challenges.findBy({ id: In(rows.map((r) => r.challengeId).filter((x): x is string => Boolean(x))) }) : [];
    return rows.map((r) => ({
      id: r.id,
      at: r.createdAt.toISOString(),
      kind: KIND_LABEL[r.kind],
      challengeId: cs.find((c) => c.id === r.challengeId)?.slug ?? null,
      challenge: cs.find((c) => c.id === r.challengeId)?.title ?? null,
      amount: toUsd(r.amount),
      signature: r.signature,
      status: r.status,
    }));
  }

  // ---------- claims and refunds ----------

  /** Claim winnings or a refund. Managed balances are paid right away; wallets get a transaction to sign. */
  async claim(userId: string, slug: string) {
    const c = await this.challengesService.bySlug(slug);
    const p = await this.participants.findOneBy({ challengeId: c.id, userId });
    if (!p) throw notFound('participation');
    if (p.claimed) throw conflict('already_claimed', 'You’ve already claimed this.');
    const kind = c.status === 'cancelled' ? 'refund' : 'claim';
    if (kind === 'claim' && (c.status !== 'ended' || !p.completed)) {
      throw new AppError('nothing_to_claim', c.status === 'ended' ? 'There’s nothing to claim from this challenge.' : 'Payouts open once the challenge is settled. We’ll let you know.');
    }
    if (!c.onChain) throw new AppError('nothing_to_claim', 'This challenge had no money involved.');
    if (p.walletKind === 'managed') {
      const ok = await this.worker.withdrawManaged(kind, c, p);
      if (!ok) throw chainFailure(new Error('send failed'));
      return { status: 'claimed' as const, amount: toUsd(p.claimable) };
    }
    const ixs = await this.solana.withdrawIxs(kind, new PublicKey(c.challengePda!), new PublicKey(p.wallet!), this.solana.requirePlatform().publicKey);
    return { status: 'needs_signature' as const, amount: toUsd(p.claimable), ...(await this.solana.buildForWallet(ixs)) };
  }

  async confirmClaim(userId: string, slug: string, signature: string) {
    const c = await this.challengesService.bySlug(slug);
    const p = await this.participants.findOneBy({ challengeId: c.id, userId });
    if (!p) throw notFound('participation');
    try {
      await this.solana.confirmExternal(signature);
    } catch (e) {
      throw chainFailure(e);
    }
    const chain = await this.solana.fetchParticipant(new PublicKey(c.challengePda!), new PublicKey(p.wallet!));
    if (!chain?.claimed) return { status: 'pending' as const };
    await this.worker.recordWithdrawal(c.status === 'cancelled' ? 'refund' : 'claim', c, p, signature);
    return { status: 'claimed' as const, amount: toUsd(p.claimable) };
  }

  // ---------- sponsoring (PRD §8 rewards, §14) ----------

  async sponsor(userId: string, slug: string, amountUsd: number, pay: 'managed' | 'external', orgSlug?: string) {
    const c = await this.challengesService.visible(slug, userId);
    if (!c.onChain || !c.challengePda) throw new AppError('not_sponsorable', 'This challenge can’t take sponsorship.');
    if (!['open', 'live'].includes(c.status) || new Date() >= c.endsAt) throw conflict('sponsorship_closed', 'Sponsorship is closed for this challenge.');
    const limits = await this.settings.limits();
    if (amountUsd < 1 || amountUsd > limits.maxSponsorUsd) throw new AppError('invalid_amount', `Sponsor between $1 and $${limits.maxSponsorUsd.toLocaleString('en')}.`);
    let orgId: string | null = null;
    if (orgSlug) {
      const m = await this.members.createQueryBuilder('m').innerJoin('organizations', 'o', 'o.id = m.org_id').where('o.slug = :orgSlug AND m.user_id = :userId', { orgSlug, userId }).getOne();
      if (!m || !['Owner', 'Admin'].includes(m.role)) throw forbidden('Only owners and admins can sponsor for this organization.');
      orgId = m.orgId;
    }
    const amount = toUnits(amountUsd);
    const wallet = pay === 'managed' ? await this.managed.find(userId) : await this.wallets.findOne({ where: { userId, kind: 'external', verifiedAt: Not(IsNull()) }, order: { primary: 'DESC' } });
    if (!wallet) throw new AppError('no_wallet', pay === 'managed' ? 'Add money to your balance first.' : 'Link a Solana wallet first.', HttpStatus.PAYMENT_REQUIRED);
    const owner = new PublicKey(wallet.address);
    const balance = await this.solana.usdcBalance(owner);
    if (balance < amount) throw new AppError('insufficient_balance', `You need $${toUsd(amount - balance).toFixed(2)} more. Add money and try again.`, HttpStatus.PAYMENT_REQUIRED);

    const contribution = await this.sponsors.save(this.sponsors.create({ challengeId: c.id, sponsorUserId: userId, orgId, wallet: wallet.address, amount, status: 'pending' }));
    const ix = await this.solana.sponsorIx(new PublicKey(c.challengePda), owner, amount);
    if (pay === 'external') return { status: 'needs_signature' as const, contributionId: contribution.id, ...(await this.solana.buildForWallet([ix])) };
    try {
      await this.managed.ensureRent(wallet.address);
      const sig = await this.solana.send([ix], [await this.managed.keypair(userId)]);
      await this.confirmSponsor(contribution.id, sig);
      return { status: 'sponsored' as const, signature: sig };
    } catch (e) {
      await this.sponsors.update({ id: contribution.id }, { status: 'failed' });
      throw chainFailure(e);
    }
  }

  async confirmSponsor(contributionId: string, signature: string, userId?: string) {
    const s = await this.sponsors.findOneBy({ id: contributionId, ...(userId ? { sponsorUserId: userId } : {}) });
    if (!s) throw notFound('sponsorship');
    if (s.status === 'confirmed') return { status: 'sponsored' as const };
    if (userId) {
      try {
        await this.solana.confirmExternal(signature);
      } catch (e) {
        await this.sponsors.update({ id: s.id }, { status: 'failed' });
        throw chainFailure(e);
      }
    }
    const c = await this.challenges.findOneByOrFail({ id: s.challengeId });
    await this.sponsors.update({ id: s.id }, { status: 'confirmed', signature });
    const chain = await this.solana.fetchChallenge(new PublicKey(c.challengePda!));
    if (chain) await this.challenges.update({ id: c.id }, { sponsorPool: BigInt(chain.sponsorPool.toString()) });
    await this.ledger.createQueryBuilder().insert().values({ userId: s.sponsorUserId, challengeId: c.id, kind: 'sponsored', amount: -s.amount, signature, status: 'confirmed', ref: `sponsor:${signature}` }).orIgnore().execute();
    this.events.emit(Events.Sponsored, { userId: s.sponsorUserId, challengeId: c.id, amount: s.amount, signature } satisfies MoneyEvent);
    return { status: 'sponsored' as const };
  }

  async reclaimSponsorship(userId: string, contributionId: string) {
    const s = await this.sponsors.findOneBy({ id: contributionId, sponsorUserId: userId, status: 'confirmed' });
    if (!s) throw notFound('sponsorship');
    if (s.reclaimed) throw conflict('already_reclaimed', 'You already took this sponsorship back.');
    const c = await this.challenges.findOneByOrFail({ id: s.challengeId });
    if (!(c.status === 'cancelled' || (c.status === 'ended' && c.finisherCount === 0))) {
      throw conflict('cannot_reclaim', 'Sponsorship comes back only if the challenge was cancelled or nobody finished.');
    }
    const ixs = await this.solana.reclaimSponsorshipIxs(new PublicKey(c.challengePda!), new PublicKey(s.wallet), this.solana.requirePlatform().publicKey);
    return { status: 'needs_signature' as const, ...(await this.solana.buildForWallet(ixs)) };
  }

  async confirmReclaim(userId: string, contributionId: string, signature: string) {
    const s = await this.sponsors.findOneBy({ id: contributionId, sponsorUserId: userId });
    if (!s) throw notFound('sponsorship');
    try {
      await this.solana.confirmExternal(signature);
    } catch (e) {
      throw chainFailure(e);
    }
    await this.worker.recordReclaim(await this.challenges.findOneByOrFail({ id: s.challengeId }), s, signature);
    return { status: 'reclaimed' as const };
  }

  async mySponsorships(userId: string) {
    const rows = await this.sponsors.find({ where: { sponsorUserId: userId, status: 'confirmed' }, order: { createdAt: 'DESC' } });
    const cs = rows.length ? await this.challenges.findBy({ id: In(rows.map((r) => r.challengeId)) }) : [];
    return rows.map((r) => {
      const c = cs.find((x) => x.id === r.challengeId)!;
      return {
        id: r.id,
        challengeId: c.slug,
        title: c.title,
        amount: toUsd(r.amount),
        reclaimed: r.reclaimed,
        canReclaim: !r.reclaimed && (c.status === 'cancelled' || (c.status === 'ended' && c.finisherCount === 0)),
      };
    });
  }

  // ---------- local currency in (Paystack) ----------

  currencies() {
    return Object.entries(CURRENCIES).map(([code, c]) => ({ code, name: c.name, symbol: c.symbol }));
  }

  async quote(currency: Currency, amount: number, direction: 'in' | 'out') {
    return direction === 'in' ? this.fx.quoteDeposit(currency, amount) : this.fx.quoteWithdrawal(currency, amount);
  }

  /**
   * Starts a local-currency top-up. The app opens Paystack's checkout with the returned access
   * code; card details and OTPs are handled there, never by us.
   */
  async startDeposit(userId: string, currency: Currency, localAmount: number, method: 'bank' | 'card') {
    const user = await this.users.findOneByOrFail({ id: userId });
    if (!user.email || !user.emailVerifiedAt) throw new AppError('email_unverified', 'Confirm your email before adding money.', HttpStatus.FORBIDDEN);
    if (user.status !== 'active') throw forbidden('Your account is under review, so adding money is paused. Email support@stakesync.app.');
    const q = await this.fx.quoteDeposit(currency, localAmount);
    if (q.usdc < 1) throw new AppError('amount_too_small', 'Add at least the equivalent of $1.');
    if (q.usdc > 5000) throw new AppError('amount_too_large', 'You can add up to $5,000 at a time.');
    await this.managed.getOrCreate(userId);
    const reference = `ss_dep_${randomCode(14).toLowerCase()}`;
    const amountMinor = BigInt(Math.round(localAmount * 100));
    const init = await this.paystack.initialize({
      email: user.email,
      amountMinor,
      currency,
      reference,
      channels: method === 'bank' ? ['bank_transfer'] : ['card'],
      callbackUrl: `${this.appUrl}/wallet?deposit=${reference}`,
      metadata: { userId, purpose: 'stake_sync_topup' },
    });
    await this.deposits.save(
      this.deposits.create({
        userId,
        reference,
        currency,
        amountMinor,
        rate: String(q.rate),
        feeUnits: toUnits(q.feeUsd),
        usdcUnits: toUnits(q.usdc),
        method,
      }),
    );
    return { reference, accessCode: init.access_code, authorizationUrl: init.authorization_url, quote: q };
  }

  async depositStatus(userId: string, reference: string) {
    const d = await this.deposits.findOneBy({ userId, reference });
    if (!d) throw notFound('payment');
    if (d.status === 'initialized') await this.verifyDeposit(reference).catch(() => undefined);
    const fresh = await this.deposits.findOneByOrFail({ id: d.id });
    return { reference, status: fresh.status, usdc: toUsd(fresh.usdcUnits), failureReason: fresh.failureReason };
  }

  /** Called by the webhook and by status polls. Idempotent. */
  async verifyDeposit(reference: string) {
    const d = await this.deposits.findOneBy({ reference });
    if (!d || d.status === 'credited' || d.status === 'failed') return;
    const tx = await this.paystack.verify(reference);
    if (tx.status === 'success') {
      if (BigInt(tx.amount) !== d.amountMinor || tx.currency !== d.currency) {
        await this.deposits.update({ id: d.id }, { status: 'failed', failureReason: 'Amount mismatch' });
        await this.audit.log(null, 'Deposit amount mismatch', reference, `Expected ${d.amountMinor} ${d.currency}, got ${tx.amount} ${tx.currency}`);
        return;
      }
      await this.deposits.update({ id: d.id, status: 'initialized' }, { status: 'paid' });
      await this.credit(d.id);
    } else if (['failed', 'abandoned', 'reversed'].includes(tx.status)) {
      await this.deposits.update({ id: d.id, status: 'initialized' }, { status: 'failed', failureReason: `Payment ${tx.status}` });
    }
  }

  /** Sends USDC from the liquidity wallet to the person's balance. Retried until it lands. */
  private async credit(depositId: string) {
    const d = await this.deposits.findOneByOrFail({ id: depositId });
    if (d.status !== 'paid') return;
    const liquidity = this.solana.liquidity;
    if (!liquidity) {
      this.log.error('LIQUIDITY_SECRET_KEY missing: paid deposit waiting for credit');
      return;
    }
    const wallet = await this.managed.getOrCreate(d.userId);
    try {
      const sig = await this.solana.send(this.solana.usdcTransferIxs(liquidity.publicKey, new PublicKey(wallet.address), d.usdcUnits, this.solana.requirePlatform().publicKey), [liquidity]);
      await this.deposits.update({ id: d.id }, { status: 'credited', creditSig: sig });
      await this.ledger.createQueryBuilder().insert().values({ userId: d.userId, kind: 'deposit', amount: d.usdcUnits, signature: sig, status: 'confirmed', ref: `deposit:${d.reference}` }).orIgnore().execute();
      this.events.emit(Events.DepositCredited, { userId: d.userId, amount: d.usdcUnits, signature: sig } satisfies MoneyEvent);
    } catch (e) {
      this.log.error(`credit ${d.reference} failed`, e instanceof Error ? e.stack : e);
    }
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async retryCredits() {
    for (const d of await this.deposits.findBy({ status: 'paid' })) await this.credit(d.id);
    // Payments people abandoned in checkout: check once after an hour.
    const stale = await this.deposits.find({ where: { status: 'initialized', createdAt: MoreThan(new Date(Date.now() - 48 * 3600_000)) }, take: 50 });
    for (const d of stale.filter((x) => Date.now() - x.createdAt.getTime() > 3600_000)) await this.verifyDeposit(d.reference).catch(() => undefined);
  }

  // ---------- bank cash-out ----------

  async banks(currency: Currency) {
    const list = await this.paystack.banks(CURRENCIES[currency].country, currency);
    return list.filter((b) => b.active).map((b) => ({ name: b.name, code: b.code }));
  }

  async resolveAccount(accountNumber: string, bankCode: string) {
    const r = await this.paystack.resolveAccount(accountNumber, bankCode);
    return { accountName: r.account_name };
  }

  async payoutAccount(userId: string) {
    const a = await this.payouts.findOneBy({ userId });
    if (!a) return null;
    const ready = a.changedAt.getTime() + this.holdHours * 3600_000;
    return { bank: a.bankName, bankCode: a.bankCode, last4: a.last4, name: a.accountName, currency: a.currency, availableFrom: new Date(ready).toISOString() };
  }

  /** Saving or changing the account starts a cooling-off period before cash-outs (withdrawal protection). */
  async setPayoutAccount(userId: string, dto: { bankCode: string; bankName: string; accountNumber: string; currency: Currency }) {
    const resolved = await this.paystack.resolveAccount(dto.accountNumber, dto.bankCode);
    const recipient = await this.paystack.createRecipient({ name: resolved.account_name, accountNumber: dto.accountNumber, bankCode: dto.bankCode, currency: dto.currency });
    const existing = await this.payouts.findOneBy({ userId });
    const row = existing ?? this.payouts.create({ userId });
    Object.assign(row, {
      bankCode: dto.bankCode,
      bankName: dto.bankName,
      accountNumber: this.crypto.seal(dto.accountNumber),
      last4: dto.accountNumber.slice(-4),
      accountName: resolved.account_name,
      currency: dto.currency,
      recipientCode: recipient.recipient_code,
      changedAt: new Date(),
    });
    await this.payouts.save(row);
    await this.notifications.notify(userId, {
      kind: 'activity',
      title: existing ? 'Your payout account changed' : 'Payout account saved',
      body: `${dto.bankName} ••••${row.last4} (${resolved.account_name}). For your safety, cash-outs to it start in ${this.holdHours} hours. If this wasn't you, change your password now.`,
      href: '/wallet',
      email: true,
    });
    return this.payoutAccount(userId);
  }

  async withdraw(userId: string, amountUsd: number) {
    const user = await this.users.findOneByOrFail({ id: userId });
    const account = await this.payouts.findOneBy({ userId });
    if (!account?.recipientCode) throw new AppError('no_payout_account', 'Add your bank account first.');
    const readyAt = account.changedAt.getTime() + this.holdHours * 3600_000;
    if (Date.now() < readyAt) {
      throw new AppError('payout_hold', `Your bank account was added recently. For your safety, cash-outs to it open ${new Date(readyAt).toUTCString().slice(0, 22)} UTC.`, HttpStatus.FORBIDDEN);
    }
    if (user.status !== 'active') throw forbidden('Your account is under review, so cash-outs are paused. Your balance is safe. Email support@stakesync.app.');
    if (amountUsd < 1) throw new AppError('amount_too_small', 'Cash out at least $1.');
    const today = await this.withdrawals.find({ where: { userId, createdAt: MoreThan(new Date(Date.now() - 86_400_000)), status: Not('failed') } });
    const used = today.reduce((s, w) => s + w.usdcUnits, 0n);
    if (used + toUnits(amountUsd) > BigInt(this.dailyLimitUsd) * USDC) {
      throw new AppError('daily_limit', `You can cash out up to $${this.dailyLimitUsd.toLocaleString('en')} a day. You have $${toUsd(BigInt(this.dailyLimitUsd) * USDC - used).toFixed(2)} left today.`);
    }
    const kp = await this.managed.keypair(userId);
    const usdc = toUnits(amountUsd);
    const balance = await this.solana.usdcBalance(kp.publicKey);
    if (balance < usdc) throw new AppError('insufficient_balance', `Your balance is $${toUsd(balance).toFixed(2)}.`, HttpStatus.PAYMENT_REQUIRED);
    const liquidity = this.solana.liquidity;
    if (!liquidity) throw new AppError('cashout_unavailable', 'Cash-outs to banks aren’t available yet.', HttpStatus.SERVICE_UNAVAILABLE);

    const q = await this.fx.quoteWithdrawal(account.currency as Currency, amountUsd);
    const reference = `ss_wd_${randomCode(14).toLowerCase()}`;
    const w = await this.withdrawals.save(
      this.withdrawals.create({ userId, usdcUnits: usdc, currency: account.currency, amountMinor: BigInt(Math.round(q.localAmount * 100)), rate: String(q.rate), reference }),
    );
    try {
      const sig = await this.solana.send(this.solana.usdcTransferIxs(kp.publicKey, liquidity.publicKey, usdc, this.solana.requirePlatform().publicKey), [kp]);
      await this.withdrawals.update({ id: w.id }, { status: 'usdc_received', transferSig: sig });
    } catch (e) {
      await this.withdrawals.update({ id: w.id }, { status: 'failed', failureReason: 'USDC transfer failed' });
      throw chainFailure(e);
    }
    try {
      const t = await this.paystack.transfer({ amountMinor: w.amountMinor, recipient: account.recipientCode, reference, reason: 'Stake-Sync cash-out' });
      await this.withdrawals.update({ id: w.id }, { providerTransferCode: t.transfer_code });
    } catch {
      // USDC already moved: send it back so the person isn't out of pocket.
      await this.reverse(w.id, 'Bank transfer could not start');
      throw new AppError('cashout_failed', 'The bank transfer couldn’t start, so your balance was not charged. Try again later.', HttpStatus.BAD_GATEWAY);
    }
    await this.ledger.createQueryBuilder().insert().values({ userId, kind: 'withdrawal', amount: -usdc, signature: null, status: 'pending', ref: `withdraw:${reference}` }).orIgnore().execute();
    return { reference, status: 'processing', localAmount: q.localAmount, currency: account.currency };
  }

  private async reverse(withdrawalId: string, reason: string) {
    const w = await this.withdrawals.findOneByOrFail({ id: withdrawalId });
    if (w.status !== 'usdc_received') return;
    const wallet = await this.managed.find(w.userId);
    const liquidity = this.solana.liquidity!;
    const sig = await this.solana.send(this.solana.usdcTransferIxs(liquidity.publicKey, new PublicKey(wallet!.address), w.usdcUnits, this.solana.requirePlatform().publicKey), [liquidity]);
    await this.withdrawals.update({ id: w.id }, { status: 'reversed', failureReason: reason });
    await this.ledger.update({ ref: `withdraw:${w.reference}` }, { status: 'failed' });
    await this.audit.log(null, 'Reversed cash-out', w.reference, `${reason}; USDC returned (${sig})`);
  }

  async myWithdrawals(userId: string) {
    const rows = await this.withdrawals.find({ where: { userId }, order: { createdAt: 'DESC' }, take: 50 });
    return rows.map((w) => ({ reference: w.reference, at: w.createdAt.toISOString(), usdc: toUsd(w.usdcUnits), currency: w.currency, localAmount: Number(w.amountMinor) / 100, status: w.status }));
  }

  // ---------- webhooks ----------

  async paystackEvent(event: { event: string; data: { reference?: string; status?: string } }) {
    const ref = event.data.reference;
    if (!ref) return;
    if (event.event === 'charge.success') return this.verifyDeposit(ref);
    if (event.event.startsWith('transfer.')) {
      const w = await this.withdrawals.findOneBy({ reference: ref });
      if (!w) return;
      if (event.event === 'transfer.success') {
        await this.withdrawals.update({ id: w.id }, { status: 'paid' });
        await this.ledger.update({ ref: `withdraw:${ref}` }, { status: 'confirmed' });
        await this.notifications.notify(w.userId, {
          kind: 'activity',
          title: 'Cash-out sent',
          body: `${w.currency} ${(Number(w.amountMinor) / 100).toLocaleString('en')} is on its way to your bank.`,
          href: '/wallet',
          dedupeKey: `wd:${ref}`,
        });
      } else if (event.event === 'transfer.failed' || event.event === 'transfer.reversed') {
        await this.reverse(w.id, `Bank transfer ${event.event.split('.')[1]}`);
        await this.notifications.notify(w.userId, {
          kind: 'problem',
          title: 'Cash-out didn’t go through',
          body: `Your bank didn't accept the transfer, so $${toUsd(w.usdcUnits)} is back in your balance. Check your payout account and try again.`,
          href: '/wallet',
          dedupeKey: `wdfail:${ref}`,
          email: true,
        });
      }
    }
  }
}
