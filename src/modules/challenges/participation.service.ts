import { RiskSignal } from '../risk/entities/risk.entities.js';
import { isDuel } from '../../common/settlement-math.js';
import { JoinRequestsService } from '../requests/join-requests.service.js';
import { OAuthService } from '../auth/oauth.service.js';
import { repoInfo } from '../verification/clients/github.js';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { AppError, conflict, notFound } from '../../common/errors.js';
import { Events, type ParticipantEvent } from '../../common/events.js';
import { REAL_MONEY_OFF, realMoneyEnabled, toUnits, toUsd } from '../../common/money.js';
import { freezeFeeFor, joinFee, leaveFeeFor } from '../../common/settlement-math.js';
import { isAccountProvider, PROVIDER_LABELS } from '../../common/providers.js';
import { CreditsService } from '../credits/credits.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { OrgMember } from '../organizations/entities/organization.entities.js';
import { LedgerEntry } from '../payments/entities/payment.entities.js';
import { chainFailure } from '../payments/solana/chain-errors.js';
import { RentService } from '../payments/solana/rent.service.js';
import { EscrowChain } from '../payments/chain/escrow-chain.js';
import { RiskService } from '../risk/risk.service.js';
import { ConnectedAccount, Wallet } from '../users/entities/user.entities.js';
import { ProofSubmission, Verification } from '../verification/entities/verification.entities.js';
import { ChallengesService } from './challenges.service.js';
import type { JoinDto } from './dto/challenge.dto.js';
import { Challenge, Participant } from './entities/challenge.entities.js';
import { currentPeriod } from './schedule.js';
import { participationView } from './views.js';
import { plural } from '../../common/plural.js';

/**
 * The result fields the day grid and history read (participationView): everything except the
 * evidence, which can be large. Add a field here if participationView starts using it.
 */
const DAY_FIELDS = { id: true, participantId: true, period: true, state: true, detail: true, provider: true, decidedAt: true, updatedAt: true } as const;

@Injectable()
export class ParticipationService {
  private readonly log = new Logger('Participation');

  constructor(
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Verification) private readonly verifications: Repository<Verification>,
    @InjectRepository(ConnectedAccount) private readonly connections: Repository<ConnectedAccount>,
    @InjectRepository(Wallet) private readonly wallets: Repository<Wallet>,
    @InjectRepository(OrgMember) private readonly members: Repository<OrgMember>,
    @InjectRepository(LedgerEntry) private readonly ledger: Repository<LedgerEntry>,
    @InjectRepository(ProofSubmission) private readonly proofs: Repository<ProofSubmission>,
    @InjectRepository(RiskSignal) private readonly signals: Repository<RiskSignal>,
    private readonly challengesService: ChallengesService,
    private readonly risk: RiskService,
    private readonly chain: EscrowChain,
    private readonly rent: RentService,
    private readonly notifications: NotificationsService,
    private readonly credits: CreditsService,
    private readonly events: EventEmitter2,
    private readonly oauth: OAuthService,
    private readonly joinRequests: JoinRequestsService,
  ) {}

  /** What stands between this person and joining, so the app can show it before they try. */
  async requirements(c: Challenge, userId: string) {
    const missing: { provider: string; how: string }[] = [];
    const conns = await this.connections.findBy({ userId, status: 'active' });
    const has = (p: string) => conns.some((c) => c.provider === p);
    for (const p of c.providers) {
      if (isAccountProvider(p) && !has(p)) missing.push({ provider: PROVIDER_LABELS[p], how: `Connect your ${PROVIDER_LABELS[p]} account` });
      if (p === 'post') {
        const platforms = c.verificationConfig.post?.platforms ?? ['x', 'linkedin', 'bluesky', 'tiktok'];
        if (!platforms.some(has)) missing.push({ provider: 'Post', how: `Connect your ${platforms.map((x) => PROVIDER_LABELS[x]).join(', ').replace(/, ([^,]*)$/, ' or $1')} account` });
      }
      if (p === 'solana' && !(await this.wallets.existsBy({ userId, kind: 'external', verifiedAt: Not(IsNull()) }))) {
        missing.push({ provider: 'Solana', how: 'Link the wallet you build with' });
      }
      if (['camera', 'health'].includes(p)) {
        // Proof comes from the phone; nothing to connect. Health needs the mobile app.
      }
    }
    return missing;
  }

  /**
   * A 1-on-1 between two accounts that share a device, network or funding source is one person
   * playing both sides, so the second one can't join.
   */
  private async assertNotLinkedOpponent(c: Challenge, userId: string) {
    if (!isDuel(c)) return;
    const others = (await this.participants.find({ where: { challengeId: c.id, status: In(['active', 'pending']) }, select: { userId: true } })).map((p) => p.userId).filter((id) => id !== userId);
    if (!others.length) return;
    const linked = await this.signals.exists({
      where: [
        { userId, linkedUserId: In(others), kind: In(['shared_device', 'shared_ip', 'shared_funding']) },
        { userId: In(others), linkedUserId: userId, kind: In(['shared_device', 'shared_ip', 'shared_funding']) },
      ],
    });
    if (linked) {
      throw new AppError('linked_accounts', 'This account shares a device, network or wallet funding with the other player, so it can’t take them on in a 1-on-1. Ask a different friend.', HttpStatus.FORBIDDEN);
    }
  }

  /**
   * For GitHub challenges where each member uses their own repository: checks the one they named
   * is on their connected GitHub account, so nobody counts someone else's commits.
   */
  private async ownRepo(c: Challenge, userId: string, given?: string) {
    if (!c.verificationConfig.github?.ownRepo) return null;
    const repo = given
      ?.trim()
      .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
      .replace(/\.git$|\/+$/g, '');
    if (!repo || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) || repo.includes('..')) {
      throw new AppError('repo_required', 'Enter the GitHub repository you’ll push to, like your-name/leetcode.');
    }
    const conn = await this.connections.findOneBy({ userId, provider: 'github', status: 'active' });
    if (!conn?.accessToken) throw new AppError('connections_required', 'Connect your GitHub account to join.', HttpStatus.FORBIDDEN);
    const token = await this.oauth.tokenFor(conn).catch(() => null);
    if (!token) throw new AppError('connections_required', 'Reconnect your GitHub account to join.', HttpStatus.FORBIDDEN);
    const info = await repoInfo(token, repo).catch(() => null);
    if (!info) throw new AppError('repo_not_found', `We can’t find ${repo} on GitHub. Check the name, and that your connected account can see it.`);
    if (info.owner.login.toLowerCase() !== conn.username.toLowerCase()) {
      throw new AppError('repo_not_yours', `${info.full_name} belongs to ${info.owner.login}. Use a repository on your own account (${conn.username}).`);
    }
    return info.full_name;
  }

  async join(userId: string, slug: string, dto: JoinDto) {
    const c = await this.challengesService.visible(slug, userId, dto.code);
    if (c.moderationHold) throw conflict('challenge_paused', 'This challenge is paused while we review it. Try again later.');
    if (c.status === 'pending_chain') throw conflict('setting_up', 'This challenge is still being set up. Try again in a minute.');
    if (c.status !== 'open' || new Date() >= c.joinBy) throw conflict('join_closed', 'Joining has closed for this challenge.');
    if (c.privacy === 'private' && dto.code !== c.inviteCode && !(await this.challengesService.canManage(c, userId)) && !(await this.joinRequests.approvedFor(c.id, userId))) {
      throw new AppError('invite_required', 'This challenge is invite-only. Use the host’s invite code, or ask to join and wait for them to accept.', HttpStatus.FORBIDDEN);
    }
    if (c.privacy === 'org' && c.orgId && !(await this.members.existsBy({ orgId: c.orgId, userId }))) {
      throw new AppError('members_only', 'This challenge is for members of the hosting organization. Join it with their invite code first.', HttpStatus.FORBIDDEN);
    }
    if (c.participantLimit && c.participantCount >= c.participantLimit) throw conflict('challenge_full', 'This challenge is full.');
    if (dto.acceptedRulesHash !== c.rulesHash) {
      throw new AppError('rules_changed', 'The rules you accepted don’t match this challenge. Review them again to join.', HttpStatus.CONFLICT);
    }
    await this.risk.assertCanJoin(userId, c.verificationLevel);
    const missing = await this.requirements(c, userId);
    if (missing.length) throw new AppError('connections_required', `${missing.map((m) => m.how).join('. ')} to join.`, HttpStatus.FORBIDDEN, { missing });
    const repo = await this.ownRepo(c, userId, dto.repo);
    await this.assertNotLinkedOpponent(c, userId);

    const stake = c.stakeMode === 'none' ? 0n : c.stakeMode === 'fixed' ? c.stakeMin : toUnits(dto.stake ?? 0);
    if (stake < c.stakeMin || stake > c.stakeMax) {
      throw new AppError('stake_out_of_range', `Choose a stake between $${toUsd(c.stakeMin)} and $${toUsd(c.stakeMax)}.`);
    }

    const existing = await this.participants.findOneBy({ challengeId: c.id, userId });
    if (existing && existing.status !== 'pending') throw conflict('already_joined', 'You’re already in this challenge.');
    if (existing) existing.repo = repo;

    if (c.currency === 'credits') {
      // A retried join whose credits were already taken just finishes, keeping what was charged.
      if (existing && (await this.credits.staked(`stake:${existing.id}`))) {
        await this.activate(c, existing, null);
        return { status: 'active' as const };
      }
      // Same model as USDC: the joining fee is paid on top of the stake, in credits.
      const fee = joinFee(stake, c.joinFeeBps);
      const p = await this.participants.save(
        Object.assign(existing ?? this.participants.create({ challengeId: c.id, userId, acceptedRulesHash: dto.acceptedRulesHash, acceptedAt: new Date(), repo }), { stake, joinFee: fee }),
      );
      try {
        await this.credits.stake(userId, stake, `stake:${p.id}`, c.id, fee, `joinfee:${p.id}`, c.creditPool);
      } catch (e) {
        await this.participants.delete({ id: p.id, status: 'pending' });
        throw e;
      }
      await this.activate(c, p, null);
      return { status: 'active' as const };
    }

    if (!c.onChain) {
      const p = existing ?? this.participants.create({ challengeId: c.id, userId, acceptedRulesHash: dto.acceptedRulesHash, acceptedAt: new Date(), repo });
      await this.activate(c, await this.participants.save(p), null);
      return { status: 'active' as const };
    }

    if (!realMoneyEnabled()) throw new AppError('real_money_off', REAL_MONEY_OFF, HttpStatus.FORBIDDEN);

    // The person's own wallet (embedded or external) signs. Stake-Sync never holds funds.
    const wallet = dto.wallet
      ? await this.wallets.findOneBy({ userId, address: dto.wallet, verifiedAt: Not(IsNull()) })
      : await this.wallets.findOne({ where: { userId, verifiedAt: Not(IsNull()) }, order: { primary: 'DESC' } });
    if (!wallet) throw new AppError('no_wallet', 'Set up your wallet first. It takes a few seconds.', HttpStatus.PAYMENT_REQUIRED);
    const owner = wallet.address;
    // The joining fee is paid on top of the stake.
    const fee = joinFee(stake, c.joinFeeBps);
    if (stake > 0n) {
      const balance = await this.chain.usdcBalance(owner);
      if (balance < stake + fee) {
        const short = toUsd(stake + fee - balance);
        const feeNote = fee > 0n ? ` (your $${toUsd(stake)} stake plus the $${toUsd(fee)} joining fee)` : '';
        throw new AppError('insufficient_balance', `You need $${short.toFixed(2)} more${feeNote}. Add money and try again.`, HttpStatus.PAYMENT_REQUIRED, {
          needed: short,
          stake: toUsd(stake),
          fee: toUsd(fee),
        });
      }
    }

    const p =
      existing ??
      this.participants.create({ challengeId: c.id, userId, acceptedRulesHash: dto.acceptedRulesHash, acceptedAt: new Date(), repo });
    Object.assign(p, { wallet: wallet.address, walletKind: wallet.kind, stake, joinFee: fee, participantPda: this.chain.participantRef(c.challengePda!, owner) });
    await this.participants.save(p);

    // Joining creates a small account whose rent the wallet pays; top it up if it has no SOL.
    await this.rent.ensure(wallet);
    // Their wallet signs; the platform pays the network fee.
    const tx = await this.chain.joinTx(c.challengePda!, owner, stake, Buffer.from(c.rulesHash, 'hex'));
    return { status: 'needs_signature' as const, ...tx };
  }

  /** The app sends the signature after the wallet submits the join transaction. */
  async confirmJoin(userId: string, slug: string, signature: string) {
    const c = await this.challengesService.bySlug(slug);
    const p = await this.participants.findOneBy({ challengeId: c.id, userId });
    if (!p) throw notFound('join');
    if (p.status !== 'pending') return { status: p.status };
    try {
      await this.chain.confirmExternal(signature);
    } catch (e) {
      throw chainFailure(e);
    }
    const onChain = await this.chain.fetchParticipant(c.challengePda!, p.wallet!);
    if (!onChain) return { status: 'pending' as const }; // not visible yet; the indexer will pick it up
    p.stake = onChain.stake;
    p.joinFee = onChain.joinFee;
    await this.activate(c, p, signature);
    return { status: 'active' as const };
  }

  async abandonJoin(userId: string, slug: string) {
    const c = await this.challengesService.bySlug(slug);
    await this.participants.delete({ challengeId: c.id, userId, status: 'pending' });
  }

  /** Marks a join final. Idempotent: the indexer may also call this. */
  async activate(c: Challenge, p: Participant, signature: string | null) {
    const res = await this.participants.update({ id: p.id, status: 'pending' }, { status: 'active', activatedAt: new Date(), joinSig: signature });
    if (!res.affected) return;
    await this.challenges.increment({ id: c.id }, 'participantCount', 1);
    const credits = c.currency === 'credits';
    // Credit stakes are recorded with the credits, never in the money history.
    if (p.stake > 0n && !credits) {
      await this.ledger
        .createQueryBuilder()
        .insert()
        .values({ userId: p.userId, challengeId: c.id, kind: 'stake_deposited', amount: -p.stake, signature, status: 'confirmed', ref: `join:${p.id}` })
        .orIgnore()
        .execute();
    }
    if (p.joinFee > 0n && !credits) {
      await this.ledger
        .createQueryBuilder()
        .insert()
        .values({ userId: p.userId, challengeId: c.id, kind: 'join_fee', amount: -p.joinFee, signature, status: 'confirmed', ref: `joinfee:${p.id}` })
        .orIgnore()
        .execute();
    }
    this.events.emit(Events.ParticipantJoined, { participantId: p.id, challengeId: c.id, userId: p.userId } satisfies ParticipantEvent);
    await this.notifications.notify(p.userId, {
      kind: 'activity',
      title: `You're in: ${c.title}`,
      body: p.stake > 0n ? `${credits ? `${toUsd(p.stake)} ${c.creditPool === 'bought' ? 'bought' : 'welcome'} credits are on the line` : `$${toUsd(p.stake)} is locked in the challenge escrow`}. It starts ${c.startsAt.toUTCString().slice(0, 16)}.` : `It starts ${c.startsAt.toUTCString().slice(0, 16)}.`,
      href: `/c/${c.slug}`,
      dedupeKey: `joined:${p.id}`,
    });
  }

  // ---------- progress ----------

  async progress(userId: string, slug: string) {
    const c = await this.challengesService.bySlug(slug);
    const p = await this.participants.findOneBy({ challengeId: c.id, userId });
    if (!p || p.status === 'pending') throw notFound('participation');
    // Only what the day grid shows: evidence can be large and isn't needed here.
    const vs = await this.verifications.find({ where: { participantId: p.id }, select: DAY_FIELDS });
    return participationView(c, p, vs);
  }

  /**
   * Leaving early: checks stop at once and the person settles as not finished, so their whole
   * stake is forfeited under the challenge's rules (the joining fee was never refundable).
   * They stay on the participant list. USDC challenges can't do this yet: the escrow program has
   * no leave instruction, so their stake settles by the rules as usual.
   */
  async leave(userId: string, slug: string) {
    const c = await this.challengesService.bySlug(slug);
    const p = await this.participants.findOneBy({ challengeId: c.id, userId });
    if (!p || p.status === 'pending') throw notFound('participation');
    if (p.leftAt) throw conflict('already_left', 'You already left this challenge.');
    if (p.status !== 'active' || p.settled || !['open', 'live', 'settling'].includes(c.status)) {
      throw conflict('cant_leave', 'Your result in this challenge is already decided, so there’s nothing to leave.');
    }
    if (c.onChain) {
      throw conflict('leave_unavailable', 'Leaving USDC challenges isn’t available yet. Your stake stays in escrow and settles by the challenge’s rules.');
    }
    // Leaving after the start: the platform keeps the early-leave fee (fixed on the challenge) from the
    // forfeited stake before forfeits are split. It costs the leaver nothing more than the stake.
    const now = new Date();
    const fee = leaveFeeFor(c, p.stake, now);
    // The status check makes two taps (or a settlement running now) safe: only one update wins.
    const res = await this.participants.update({ id: p.id, status: 'active', settled: false, leftAt: IsNull() }, { status: 'failed', leftAt: now, leaveFee: fee });
    if (!res.affected) throw conflict('cant_leave', 'Your result in this challenge was decided just now, so there’s nothing to leave.');
    const unit = c.currency === 'credits' ? ' in credits' : '';
    if (isDuel(c)) {
      // A 1-on-1 can't go on with one person: it ends now, and the other side wins (or the stake comes
      // back if nobody had accepted yet). Settled before we answer, so the app shows it ended.
      await this.events.emitAsync(Events.DuelForfeited, { participantId: p.id, challengeId: c.id, userId } satisfies ParticipantEvent);
      await this.notifications.notify(userId, {
        kind: 'penalty',
        title: `You forfeited ${c.title}`,
        body: p.stake > 0 ? `The 1-on-1 has ended. Your $${toUsd(p.stake).toFixed(2)} stake${unit} goes to the other person, less Stake-Sync’s fee.` : 'The 1-on-1 has ended.',
        href: `/c/${c.slug}`,
        dedupeKey: `left:${p.id}`,
      });
      return this.progress(userId, slug);
    }
    const feeNote = fee > 0n ? ` Stake-Sync keeps ${toUsd(fee).toFixed(2)} of it as the ${c.leaveFeeBps / 100}% early-leave fee; the rest is split by the challenge’s rules.` : ' It goes to the challenge’s forfeit pool.';
    await this.notifications.notify(userId, {
      kind: 'penalty',
      title: `You left ${c.title}`,
      body: p.stake > 0n ? `Your $${toUsd(p.stake).toFixed(2)} stake${unit} is forfeited.${feeNote}` : 'Your checks have stopped. You can join other challenges any time.',
      href: `/c/${c.slug}`,
      dedupeKey: `left:${p.id}`,
    });
    return this.progress(userId, slug);
  }

  /** Everything the person is in, newest first, with progress. */
  async mine(userId: string) {
    const ps = await this.participants.find({ where: { userId, status: Not('pending') }, relations: { challenge: true }, order: { createdAt: 'DESC' } });
    const [vs, views] = await Promise.all([
      ps.length ? this.verifications.find({ where: { participantId: In(ps.map((p) => p.id)) }, select: DAY_FIELDS }) : [],
      this.challengesService.views(ps.map((p) => p.challenge!)),
    ]);
    const byParticipant = new Map<string, typeof vs>();
    for (const v of vs) byParticipant.set(v.participantId, [...(byParticipant.get(v.participantId) ?? []), v]);
    return ps.map((p, i) => ({
      challenge: views[i],
      participation: participationView(p.challenge!, p, byParticipant.get(p.id) ?? []),
    }));
  }

  /**
   * Challenges you run: ones you created, and ones run by organizations you own or administer.
   * Includes how many proofs are waiting for your review and whether you're also taking part.
   */
  async hosting(userId: string) {
    const orgIds = (await this.members.findBy({ userId, role: In(['Owner', 'Admin']) })).map((m) => m.orgId);
    const cs = await this.challenges.find({
      where: [{ creatorId: userId }, ...(orgIds.length ? [{ orgId: In(orgIds) }] : [])],
      order: { startsAt: 'DESC' },
      take: 100,
    });
    if (!cs.length) return [];
    const ids = cs.map((c) => c.id);
    const [views, waiting, mine] = await Promise.all([
      this.challengesService.views(cs),
      this.proofs
        .createQueryBuilder('p')
        .select('p.challenge_id', 'challengeId')
        .addSelect('COUNT(*)::int', 'n')
        .where("p.challenge_id IN (:...ids) AND p.status = 'pending_review' AND p.user_id <> :userId", { ids, userId })
        .groupBy('p.challenge_id')
        .getRawMany<{ challengeId: string; n: number }>(),
      this.participants.find({ where: { userId, challengeId: In(ids), status: Not('pending') }, select: { challengeId: true } }),
    ]);
    return cs.map((c, i) => ({
      challenge: views[i],
      waiting: waiting.find((w) => w.challengeId === c.id)?.n ?? 0,
      joined: mine.some((p) => p.challengeId === c.id),
      createdByYou: c.creatorId === userId,
    }));
  }

  // ---------- emergency freeze (PRD §20) ----------

  async freeze(userId: string, slug: string, day: number) {
    const c = await this.challengesService.bySlug(slug);
    const p = await this.participants.findOneBy({ challengeId: c.id, userId });
    if (!p || p.status !== 'active') throw notFound('participation');
    if (c.freezePeriods === 0) throw conflict('freeze_unavailable', 'This challenge doesn’t allow freezes.');
    if (p.freezeUsed) throw conflict('freeze_used', 'You’ve already used your freeze in this challenge.');
    const first = day - 1;
    const cur = currentPeriod(c) ?? (new Date() < c.startsAt ? 0 : c.periodCount);
    const last = first + c.freezePeriods - 1;
    if (first < cur || last >= c.periodCount) {
      throw new AppError('freeze_invalid', `A freeze covers ${plural(c.freezePeriods, 'day')}. It has to start today or later and end by the challenge's last day.`);
    }
    const missed = await this.verifications.findOne({ where: { participantId: p.id, state: 'failed' }, order: { period: 'DESC' } });
    if (missed && missed.period >= first) throw new AppError('freeze_invalid', 'A freeze can’t cover a day already marked missed.');

    if (c.onChain) {
      return { status: 'needs_signature' as const, ...(await this.chain.freezeTx(c.challengePda!, p.wallet!, first)) };
    }
    const fee = freezeFeeFor(c, p.stake);
    if (fee > 0n) {
      // The fee and the freeze commit together: no fee without the freeze, no freeze without the fee.
      await this.participants.manager.transaction(async (m) => {
        await this.credits.charge(userId, fee, `freeze_fee:${p.id}`, c.id, 'freeze_fee', c.creditPool, 'A freeze', m);
        const res = await m.update(Participant, { id: p.id, freezeUsed: false }, { freezeUsed: true, freezeFrom: first });
        if (!res.affected) throw conflict('freeze_used', 'You’ve already used your freeze in this challenge.');
      });
      return { status: 'frozen' as const, from: day, days: c.freezePeriods, fee: toUsd(fee) };
    }
    await this.applyFreeze(p, first);
    return { status: 'frozen' as const, from: day, days: c.freezePeriods, fee: 0 };
  }

  async confirmFreeze(userId: string, slug: string, signature: string) {
    const c = await this.challengesService.bySlug(slug);
    const p = await this.participants.findOneByOrFail({ challengeId: c.id, userId });
    try {
      await this.chain.confirmExternal(signature);
    } catch (e) {
      throw chainFailure(e);
    }
    const onChain = await this.chain.fetchParticipant(c.challengePda!, p.wallet!);
    if (!onChain?.freezeUsed) return { status: 'pending' as const };
    const first = onChain.frozen[0] ?? 0;
    await this.applyFreeze(p, first);
    return { status: 'frozen' as const, from: first + 1, days: c.freezePeriods };
  }

  private async applyFreeze(p: Participant, first: number) {
    await this.participants.update({ id: p.id }, { freezeUsed: true, freezeFrom: first });
  }
}
