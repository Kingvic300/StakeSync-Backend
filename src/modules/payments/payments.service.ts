import { HttpStatus, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { In, IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { AppError, conflict, forbidden, notFound } from '../../common/errors.js';
import { Events, type MoneyEvent } from '../../common/events.js';
import { REAL_MONEY_OFF, realMoneyEnabled, toUnits, toUsd } from '../../common/money.js';
import { isDuel } from '../../common/settlement-math.js';
import { SettingsService } from '../../core/settings.service.js';
import { ChallengesService } from '../challenges/challenges.service.js';
import { CREDIT_LABEL, CreditsService } from '../credits/credits.service.js';
import { PaystackService } from '../credits/paystack.service.js';
import { Challenge, Participant } from '../challenges/entities/challenge.entities.js';
import { OrgMember } from '../organizations/entities/organization.entities.js';
import { User, Wallet } from '../users/entities/user.entities.js';
import { ChainWorkerService } from './chain-worker.service.js';
import { LedgerEntry, SponsorContribution, type LedgerKind } from './entities/payment.entities.js';
import { chainFailure } from './solana/chain-errors.js';
import { RentService } from './solana/rent.service.js';
import { EscrowChain } from './chain/escrow-chain.js';

const KIND_LABEL: Record<LedgerKind, string> = {
  stake_deposited: 'Stake deposited',
  stake_returned: 'Stake returned',
  reward_claimed: 'Reward claimed',
  refund: 'Stake refunded',
  sponsored: 'Sponsored',
  sponsorship_reclaimed: 'Sponsorship returned',
  penalty: 'Penalty',
  join_fee: 'Joining fee',
  sponsor_fee: 'Sponsorship fee',
  sponsor_fee_refund: 'Sponsorship fee refunded',
  sent: 'Sent to a wallet',
  added: 'Added money',
  cashed_out: 'Cashed out',
};

@Injectable()
export class PaymentsService {
  constructor(
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Wallet) private readonly wallets: Repository<Wallet>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(LedgerEntry) private readonly ledger: Repository<LedgerEntry>,
    @InjectRepository(SponsorContribution) private readonly sponsors: Repository<SponsorContribution>,
    @InjectRepository(OrgMember) private readonly members: Repository<OrgMember>,
    private readonly chain: EscrowChain,
    private readonly rent: RentService,
    private readonly worker: ChainWorkerService,
    private readonly challengesService: ChallengesService,
    private readonly settings: SettingsService,
    private readonly credits: CreditsService,
    private readonly paystack: PaystackService,
    private readonly events: EventEmitter2,
  ) {}

  // ---------- wallet (PRD §16, §18) ----------

  /** Separate buckets, as PRD §18 requires: available, locked stakes, claimable, forfeited. */
  async summary(userId: string) {
    // On-chain balances need the wallets first; the stake and reward totals don't, so they load meanwhile.
    // Credits-only mode never reads wallets: they're only for buying credits.
    const realMoney = realMoneyEnabled();
    const onChain = this.wallets
      .find({ where: { userId }, order: { primary: 'DESC', createdAt: 'ASC' } })
      .then((ws) =>
        Promise.all(
          ws.map(async (w) => {
            // Wallets from an older chain (Solana) can't be read on this one: no balance, flagged instead.
            const here = this.chain.isWalletAddress(w.address);
            const read = realMoney && here;
            const [usdc, native] = await Promise.all([
              read ? this.chain.usdcBalance(w.address).catch(() => null) : Promise.resolve(null),
              read ? this.chain.nativeBalance(w.address).catch(() => null) : Promise.resolve(null),
            ]);
            return { w, here, usdc, native };
          }),
        ),
      );
    const [balances, all, rewards, creditBalance] = await Promise.all([
      onChain,
      this.participants.find({ where: { userId, status: Not('pending') }, relations: { challenge: true } }),
      this.ledger.createQueryBuilder('l').select('COALESCE(SUM(l.amount), 0)', 'sum').where("l.user_id = :userId AND l.kind = 'reward_claimed'", { userId }).getRawOne<{ sum: string }>(),
      this.credits.balance(userId),
    ]);
    const [buckets, funds] = await Promise.all([this.credits.balances(userId), this.credits.withdrawable(userId)]);
    // Credit stakes have their own balance and never count as money.
    const parts = all.filter((p) => p.challenge!.currency !== 'credits');
    // Credit winnings: what a settled finisher got beyond their own stake (less any penalty), by bucket.
    const won = (pool: 'bought' | 'welcome') =>
      all
        .filter((p) => p.challenge!.currency === 'credits' && p.challenge!.creditPool === pool && p.settled && p.claimable > 0n)
        .reduce((s, p) => {
          const back = p.stake - p.penalty;
          return s + (p.claimable > back ? p.claimable - back : 0n);
        }, 0n);
    const rewardsBought = won('bought');
    const rewardsWelcome = won('welcome');
    const creditsLocked = all.filter((p) => p.challenge!.currency === 'credits' && p.status === 'active' && !p.settled).reduce((s, p) => s + p.stake, 0n);
    const wallets = balances.map((b) => b.w);
    const locked = parts.filter((p) => p.status === 'active' && !p.settled).reduce((s, p) => s + p.stake, 0n);
    const claimable = parts.filter((p) => !p.claimed && p.claimable > 0n).reduce((s, p) => s + p.claimable, 0n);
    const forfeited = parts.filter((p) => p.settled).reduce((s, p) => s + (p.completed ? p.penalty : p.stake), 0n);
    const primary = wallets.find((w) => w.primary) ?? wallets[0];
    // Stakes and transfers are paid from the main wallet, so that's what's available. null when
    // the chain couldn't be read, so the app says so instead of showing $0.
    const mainRow = primary ? balances.find((b) => b.w.id === primary.id)! : null;
    // A main wallet from another chain holds nothing usable here: 0, not "couldn't read".
    const main = mainRow && realMoney && mainRow.here ? mainRow.usdc : 0n;
    const coin = this.chain.kind === 'stellar' ? 'XLM' : 'SOL';
    return {
      /** False until mainnet: no USDC balance is read, and the apps show buying credits as coming soon. */
      realMoney,
      address: primary ? `${primary.address.slice(0, 4)}…${primary.address.slice(-4)}` : null,
      available: main === null ? null : toUsd(main),
      /** The main wallet's own coin (XLM on Stellar): only for its account minimum, Stake-Sync pays fees. */
      native: mainRow?.here && realMoney ? { coin, amount: mainRow.native } : null,
      /** The main wallet is on another chain (an old Solana wallet): link a wallet on this chain to stake. */
      mainWalletOtherChain: Boolean(mainRow && !mainRow.here),
      locked: toUsd(locked),
      claimable: toUsd(claimable),
      forfeited: toUsd(forfeited),
      /** Everything won on top of stakes: USDC claims plus credit winnings in both buckets. */
      lifetimeRewards: toUsd(BigInt(rewards?.sum ?? '0') + rewardsBought + rewardsWelcome),
      wallets: balances.map(({ w, here, usdc, native }) => ({
        address: w.address,
        kind: w.kind,
        primary: w.primary,
        /** Which chain the address belongs to; only this API's chain has balances. */
        chain: here ? this.chain.kind : this.chain.kind === 'stellar' ? 'solana' : 'stellar',
        usdc: usdc === null ? null : toUsd(usdc),
        native: here ? { coin, amount: native } : null,
      })),
      claims: parts
        .filter((p) => !p.claimed && p.claimable > 0n)
        .map((p) => ({
          challengeId: p.challenge!.slug,
          title: p.challenge!.title,
          amount: toUsd(p.claimable),
          kind: p.challenge!.status === 'cancelled' ? 'refund' : 'claim',
        })),
      /**
       * Credits in two buckets. Welcome credits are play money for welcome-credit challenges.
       * Bought credits (and winnings from bought-credit challenges) can be withdrawn: `cashable`.
       */
      credits: {
        balance: toUsd(creditBalance),
        bought: toUsd(buckets.bought),
        welcome: toUsd(buckets.welcome),
        locked: toUsd(creditsLocked),
        /** Bought credits that can be withdrawn now; recent card and bank purchases wait out their hold first. */
        cashable: toUsd(funds.cashable),
        held: toUsd(funds.held),
        heldUntil: funds.heldUntil?.toISOString() ?? null,
        /** Lifetime winnings in each bucket. Bought winnings can be withdrawn; welcome winnings can't. */
        rewardsBought: toUsd(rewardsBought),
        rewardsWelcome: toUsd(rewardsWelcome),
      },
      /** How credits can be bought right now (card through Paystack when it's set up). */
      buyCredits: await this.paystack.info(),
    };
  }

  async history(userId: string, before?: string) {
    const [rows, creditRows] = await Promise.all([
      this.ledger
        .find({
          where: { userId, ...(before ? { createdAt: LessThan(new Date(before)) } : {}) },
          order: { createdAt: 'DESC' },
          take: 100,
        })
        .then((list) => list.filter((r) => !(r.status === 'pending' && !r.signature && r.ref?.startsWith('send:')))), // never signed: nothing was sent
      this.credits.list(userId, before),
    ]);
    const ids = [...rows, ...creditRows].map((r) => r.challengeId).filter((x): x is string => Boolean(x));
    const cs = ids.length ? await this.challenges.findBy({ id: In(ids) }) : [];
    const credit = creditRows.map((r) => ({
      id: r.id,
      at: r.createdAt.toISOString(),
      kind: CREDIT_LABEL[r.kind],
      challengeId: cs.find((c) => c.id === r.challengeId)?.slug ?? null,
      challenge: cs.find((c) => c.id === r.challengeId)?.title ?? null,
      amount: toUsd(r.amount),
      signature: null,
      status: 'confirmed' as const,
      fiatAmount: null,
      fiatCurrency: null,
      detail: null,
      reference: null,
      currency: 'credits' as const,
      /** Which kind of credits moved: bought (withdrawable) or welcome (play money). */
      bucket: r.bucket,
    }));
    const money = rows.map((r) => ({
      id: r.id,
      at: r.createdAt.toISOString(),
      kind: KIND_LABEL[r.kind],
      challengeId: cs.find((c) => c.id === r.challengeId)?.slug ?? null,
      challenge: cs.find((c) => c.id === r.challengeId)?.title ?? null,
      amount: toUsd(r.amount),
      signature: r.signature,
      status: r.status,
      // Top-ups and cash-outs in local currency; null for everything else.
      fiatAmount: r.fiatAmount === null ? null : Number(r.fiatAmount),
      fiatCurrency: r.fiatCurrency,
      detail: r.detail,
      reference: r.externalRef,
      currency: 'usd' as const,
    }));
    return [...money, ...credit].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100);
  }

  // ---------- claims and refunds ----------

  /** Claim winnings or a refund: returns a transaction for the person's wallet to sign. */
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
    return { status: 'needs_signature' as const, amount: toUsd(p.claimable), ...(await this.chain.withdrawTx(kind, c.challengePda!, p.wallet!)) };
  }

  async confirmClaim(userId: string, slug: string, signature: string) {
    const c = await this.challengesService.bySlug(slug);
    const p = await this.participants.findOneBy({ challengeId: c.id, userId });
    if (!p) throw notFound('participation');
    try {
      await this.chain.confirmExternal(signature);
    } catch (e) {
      throw chainFailure(e);
    }
    const chain = await this.chain.fetchParticipant(c.challengePda!, p.wallet!);
    if (!chain?.claimed) return { status: 'pending' as const };
    await this.worker.recordWithdrawal(c.status === 'cancelled' ? 'refund' : 'claim', c, p, signature);
    return { status: 'claimed' as const, amount: toUsd(p.claimable) };
  }

  // ---------- sponsoring (PRD §8 rewards, §14) ----------

  async sponsor(userId: string, slug: string, amountUsd: number, orgSlug?: string) {
    const c = await this.challengesService.visible(slug, userId);
    if (c.currency === 'credits') return this.sponsorInCredits(userId, c, amountUsd, orgSlug);
    if (!realMoneyEnabled()) throw new AppError('real_money_off', REAL_MONEY_OFF, HttpStatus.FORBIDDEN);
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
    // Organizations pay a fee on top, held by the platform until the challenge ends (refunded if cancelled).
    // Stellar can't carry the fee in the same transaction, so organizations sponsor there fee-free.
    const fee = orgId && this.chain.sponsorFeeSupported ? (amount * BigInt((await this.settings.fees()).orgSponsorBps ?? 500)) / 10_000n : 0n;
    const wallet = await this.wallets.findOne({ where: { userId, verifiedAt: Not(IsNull()) }, order: { primary: 'DESC' } });
    if (!wallet) throw new AppError('no_wallet', 'Set up your wallet first. It takes a few seconds.', HttpStatus.PAYMENT_REQUIRED);
    const balance = await this.chain.usdcBalance(wallet.address);
    if (balance < amount + fee) throw new AppError('insufficient_balance', `You need $${toUsd(amount + fee - balance).toFixed(2)} more. Add money and try again.`, HttpStatus.PAYMENT_REQUIRED);

    // Unconfirmed sponsorships are cheap to create; keep them few so they can't pile up.
    const open = await this.sponsors.countBy({ sponsorUserId: userId, challengeId: c.id, status: 'pending', createdAt: MoreThan(new Date(Date.now() - 30 * 60_000)) });
    if (open >= 3) throw conflict('too_many_pending', 'You have sponsorships waiting for your wallet. Finish or wait for those first.');
    const contribution = await this.sponsors.save(this.sponsors.create({ challengeId: c.id, sponsorUserId: userId, orgId, wallet: wallet.address, amount, fee, status: 'pending' }));
    await this.rent.ensure(wallet); // the first sponsorship creates a small account
    return { status: 'needs_signature' as const, contributionId: contribution.id, fee: toUsd(fee), ...(await this.chain.sponsorTx(c.challengePda, wallet.address, amount, fee)) };
  }

  /** The organization a sponsorship is made for, when the person is one of its owners or admins. */
  private async sponsoringOrg(userId: string, orgSlug?: string) {
    if (!orgSlug) return null;
    const m = await this.members.createQueryBuilder('m').innerJoin('organizations', 'o', 'o.id = m.org_id').where('o.slug = :orgSlug AND m.user_id = :userId', { orgSlug, userId }).getOne();
    if (!m || !['Owner', 'Admin'].includes(m.role)) throw forbidden('Only owners and admins can sponsor for this organization.');
    return m.orgId;
  }

  /**
   * Adds to a bought-credit challenge's sponsor pool from the person's bought credits. Anyone who can
   * see the challenge can sponsor it until it ends; organizations pay their fee on top. The pool is
   * split equally between finishers, or returned to each sponsor if nobody finishes (and with the fee
   * if the challenge is cancelled).
   */
  private async sponsorInCredits(userId: string, c: Challenge, amountUsd: number, orgSlug?: string) {
    if (c.creditPool !== 'bought') throw new AppError('not_sponsorable', 'Welcome-credit challenges don’t have sponsor pools: welcome credits are play money.');
    if (isDuel(c)) throw new AppError('not_sponsorable', '1-on-1s don’t have sponsor pools: the winner takes the other person’s stake.');
    if (!['open', 'live'].includes(c.status) || new Date() >= c.endsAt) throw conflict('sponsorship_closed', 'Sponsorship is closed for this challenge.');
    const limits = await this.settings.limits();
    if (!Number.isInteger(amountUsd) || amountUsd < 1) throw new AppError('invalid_amount', 'Sponsor at least $1 (10 credits), in whole dollars.');
    const room = limits.maxSponsorUsd - Math.floor(toUsd(c.sponsorPool));
    if (amountUsd > room) {
      throw new AppError('invalid_amount', room > 0 ? `This pool can take up to ${(room * 10).toLocaleString('en')} more credits.` : 'This sponsor pool is full.');
    }
    const orgId = await this.sponsoringOrg(userId, orgSlug);
    const amount = toUnits(amountUsd);
    const fee = orgId ? (amount * BigInt((await this.settings.fees()).orgSponsorBps ?? 500)) / 10_000n : 0n;
    const ref = `sponsor:${c.id}:${randomUUID()}`;
    await this.credits.sponsor(userId, c.id, amount, fee, ref);
    // Kept with the on-chain ones so organizations see it under Sponsorship.
    await this.sponsors.save(
      this.sponsors.create({ challengeId: c.id, sponsorUserId: userId, orgId, wallet: 'credits', amount, fee, status: 'confirmed', signature: ref.slice(0, 100), feeStatus: fee > 0n ? 'paid' : 'none' }),
    );
    this.events.emit(Events.Sponsored, { userId, challengeId: c.id, amount, signature: ref } satisfies MoneyEvent);
    return { status: 'sponsored' as const, amount: amountUsd, fee: toUsd(fee) };
  }

  /**
   * Confirms a sponsorship from its transaction. The signature must belong to this contribution
   * alone (unique in the database) and the transaction must have moved at least the amount from the
   * sponsor's wallet into this challenge's vault. Otherwise one real sponsorship could confirm many
   * and each would get its fee refunded from the platform wallet (audit C1).
   */
  async confirmSponsor(contributionId: string, signature: string, userId: string) {
    const s = await this.sponsors.findOneBy({ id: contributionId, sponsorUserId: userId });
    if (!s) throw notFound('sponsorship');
    if (s.status === 'confirmed') {
      if (s.signature === signature) return { status: 'sponsored' as const };
      throw conflict('already_confirmed', 'This sponsorship is already confirmed with another transaction.');
    }
    if (await this.sponsors.exists({ where: [{ signature, id: Not(s.id) }, { feeSignature: signature, id: Not(s.id) }] })) {
      throw conflict('signature_used', 'That transaction is already recorded for another sponsorship.');
    }
    try {
      if (!(await this.chain.confirmExternal(signature))) return { status: 'pending' as const };
    } catch (e) {
      await this.sponsors.update({ id: s.id, status: 'pending' }, { status: 'failed' });
      throw chainFailure(e);
    }
    const c = await this.challenges.findOneByOrFail({ id: s.challengeId });
    if (!c.challengePda || !(await this.chain.verifySponsor(signature, s.wallet, c.challengePda, c.vaultPda ?? '', s.amount))) {
      throw new AppError('transfer_mismatch', 'That transaction isn’t this sponsorship. If money left your wallet, contact support with the transaction link.');
    }
    try {
      const res = await this.sponsors.update({ id: s.id, status: In(['pending', 'failed']) }, { status: 'confirmed', signature });
      if (!res.affected) return { status: 'sponsored' as const }; // confirmed by a parallel request
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw conflict('signature_used', 'That transaction is already recorded for another sponsorship.');
      throw e;
    }
    const chain = await this.chain.fetchChallenge(c.challengePda);
    if (chain) await this.challenges.update({ id: c.id }, { sponsorPool: chain.sponsorPool });
    await this.ledger.createQueryBuilder().insert().values({ userId: s.sponsorUserId, challengeId: c.id, kind: 'sponsored', amount: -s.amount, signature, status: 'confirmed', ref: `sponsor:${signature}` }).orIgnore().execute();
    await this.worker.recordSponsorFee({ ...s, status: 'confirmed', signature }, signature);
    this.events.emit(Events.Sponsored, { userId: s.sponsorUserId, challengeId: c.id, amount: s.amount, signature } satisfies MoneyEvent);
    return { status: 'sponsored' as const };
  }

  async reclaimSponsorship(userId: string, contributionId: string) {
    const s = await this.sponsors.findOneBy({ id: contributionId, sponsorUserId: userId, status: 'confirmed' });
    if (!s) throw notFound('sponsorship');
    if (s.reclaimed) throw conflict('already_reclaimed', 'You already took this sponsorship back.');
    if (s.wallet === 'credits') throw conflict('automatic_refund', 'Credit sponsorships come back to your bought credits on their own if the challenge is cancelled or nobody finishes.');
    const c = await this.challenges.findOneByOrFail({ id: s.challengeId });
    if (!(c.status === 'cancelled' || (c.status === 'ended' && c.finisherCount === 0))) {
      throw conflict('cannot_reclaim', 'Sponsorship comes back only if the challenge was cancelled or nobody finished.');
    }
    return { status: 'needs_signature' as const, ...(await this.chain.reclaimTx(c.challengePda!, s.wallet)) };
  }

  async confirmReclaim(userId: string, contributionId: string, signature: string) {
    const s = await this.sponsors.findOneBy({ id: contributionId, sponsorUserId: userId });
    if (!s) throw notFound('sponsorship');
    try {
      await this.chain.confirmExternal(signature);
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

  // ---------- sending USDC to another wallet ----------

  /**
   * A transfer from the person's own wallet for them to sign. The platform pays the network fee;
   * a new destination account is paid for from the person's wallet (topped up within the rent cap).
   */
  async sendUsdc(userId: string, toAddress: string, amountUsd: number) {
    const user = await this.users.findOneByOrFail({ id: userId });
    if (user.status !== 'active') throw forbidden('Your account is under review, so sending money is paused. Email stakesync2@gmail.com.');
    if (!this.chain.isWalletAddress(toAddress)) {
      const net = this.chain.kind === 'stellar' ? 'Stellar' : 'Solana';
      throw new AppError('invalid_address', `That isn’t a ${net} wallet address. Check it and try again.`);
    }
    const to = toAddress;
    const wallet = await this.wallets.findOne({ where: { userId, verifiedAt: Not(IsNull()) }, order: { primary: 'DESC' } });
    if (!wallet) throw new AppError('no_wallet', 'Set up your wallet first. It takes a few seconds.', HttpStatus.PAYMENT_REQUIRED);
    const from = wallet.address;
    if (from === to) throw new AppError('same_wallet', 'That’s the wallet the money is already in.');
    const amount = toUnits(amountUsd);
    const balance = await this.chain.usdcBalance(from);
    if (balance < amount) throw new AppError('insufficient_balance', `You have $${toUsd(balance).toFixed(2)} available to send.`, HttpStatus.PAYMENT_REQUIRED);

    const id = randomUUID();
    await this.ledger.save(this.ledger.create({ userId, challengeId: null, kind: 'sent', amount: -amount, status: 'pending', ref: `send:${id}`, signature: null }));
    await this.rent.ensure(wallet); // in case the destination needs a USDC account
    return { status: 'needs_signature' as const, sendId: id, ...(await this.chain.transferTx(from, to, amount)), to };
  }

  /** After the wallet sends it: checks the chain really moved the money before recording it. */
  async confirmSend(userId: string, sendId: string, toAddress: string, signature: string) {
    const row = await this.ledger.findOneBy({ userId, ref: `send:${sendId}` });
    if (!row) throw notFound('transfer');
    if (row.status === 'confirmed') return { status: 'sent' as const };
    const wallet = await this.wallets.findOne({ where: { userId, verifiedAt: Not(IsNull()) }, order: { primary: 'DESC' } });
    if (!wallet) throw notFound('wallet');
    // One transaction confirms one transfer.
    if (await this.ledger.existsBy({ kind: 'sent', signature, id: Not(row.id) })) throw conflict('signature_used', 'That transaction is already recorded for another transfer.');
    try {
      if (!(await this.chain.confirmExternal(signature))) {
        await this.ledger.update({ id: row.id }, { signature }); // shows in history as pending, not lost
        return { status: 'pending' as const };
      }
    } catch (e) {
      await this.ledger.update({ id: row.id }, { status: 'failed', signature });
      throw chainFailure(e);
    }
    const ok = await this.chain.verifyTransfer(signature, wallet.address, toAddress, -row.amount);
    if (!ok) throw new AppError('transfer_mismatch', 'We couldn’t match that transaction to this transfer. If money left your wallet, contact support with the transaction link.');
    await this.ledger.update({ id: row.id }, { status: 'confirmed', signature });
    return { status: 'sent' as const };
  }
}
