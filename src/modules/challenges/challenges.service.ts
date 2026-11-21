import { JoinRequestsService } from '../requests/join-requests.service.js';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, In, Repository } from 'typeorm';
import { SponsorContribution } from '../payments/entities/payment.entities.js';
import { randomCode } from '../../common/crypto.js';
import { openImage } from '../../common/images.js';
import { AppError, forbidden, notFound } from '../../common/errors.js';
import { Events, type ChallengeEvent } from '../../common/events.js';
import { REAL_MONEY_OFF, realMoneyEnabled, toUnits, toUsd, USDC } from '../../common/money.js';
import { isDuel, ladderBps } from '../../common/settlement-math.js';
import { AuditService } from '../../core/audit.service.js';
import { SettingsService } from '../../core/settings.service.js';
import { StorageService } from '../../core/storage.service.js';
import { CreditsService } from '../credits/credits.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { Organization, OrgMember } from '../organizations/entities/organization.entities.js';
import { ConnectedAccount, User } from '../users/entities/user.entities.js';
import type { CreateChallengeDto, ListChallengesQuery } from './dto/challenge.dto.js';
import { Challenge, ChallengeRule, Participant, type ReadingConfig, type VerificationConfig, type VerificationLevel } from './entities/challenge.entities.js';
import { TERMS_VERSION } from '../../common/terms.js';
import { rulesDocument } from './rules.js';
import { sanitizeVerificationConfig } from './verification-config.js';
import { zonedMidnight } from './schedule.js';
import { leetcodeQuestion } from '../verification/clients/leetcode.js';
import { ReadingBook } from '../reading/reading.entities.js';
import { steamEnabled } from '../verification/clients/steam.js';
import { twitchEnabled } from '../verification/clients/twitch.js';
import { livePostPlatforms } from '../verification/clients/posts.js';
import { healthEnabled } from '../../common/providers.js';
import { assignedProblems } from '../verification/leetcode-assigned.js';
import { currentPeriod } from './schedule.js';
import { reachedAt, standingCompare } from './standings.js';
import { challengeView, defaultUnit, person, requirementText, stakeLost } from './views.js';
import { plural } from '../../common/plural.js';

const DAY = 86_400;
/** Highest stake (USD) when other members confirm the days. */
export const FRIEND_CHECK_MAX_STAKE = 20n;

function defaultConfig(c: CreateChallengeDto): VerificationConfig {
  const given = sanitizeVerificationConfig(c.verificationConfig);
  const out: VerificationConfig = {};
  for (const p of c.providers) {
    if (p === 'github') out.github = { minChangedLines: 5, countPullRequests: true, mergedOnly: c.mode === 'count', ...given.github };
    if (p === 'solana') out.solana = { cluster: 'devnet', activity: c.mode === 'count' ? 'deploy' : 'transaction', ...given.solana };
    if (p === 'leetcode') out.leetcode = { newOnly: true, ...given.leetcode };
    if (p === 'codeforces') out.codeforces = { ...given.codeforces };
    if (p === 'wakatime') out.wakatime = { minMinutes: 30, ...given.wakatime };
    if (p === 'duolingo') out.duolingo = { minXp: 10, ...given.duolingo };
    if (p === 'chesscom' || p === 'lichess') out[p] = { minGames: 1, ...given[p] };
    if (p === 'youtube') out.youtube = { minUploads: 1, ...given.youtube };
    if (p === 'twitch') out.twitch = { minMinutes: 60, ...given.twitch };
    if (p === 'steam') {
      if (!given.steam) throw new AppError('invalid_verification', 'Choose the Steam game people unlock achievements in.');
      out.steam = given.steam;
    }
    if (p === 'todoist') out.todoist = { minTasks: 3, ...given.todoist };
    if (p === 'friends') out.friends = { minConfirms: 1, ...given.friends };
    if (p === 'checkin') out.checkin = { radiusM: 150, ...given.checkin };
    if (p === 'post') {
      const post = { platforms: livePostPlatforms(), ...given.post };
      // Platforms that are switched off are dropped; a challenge on only those can't be checked.
      const platforms = post.platforms.filter((x) => livePostPlatforms().includes(x));
      if (!platforms.length) throw new AppError('provider_off', 'TikTok posts can’t be checked yet. Pick X, LinkedIn or Bluesky.');
      out.post = { ...post, platforms };
    }
    if (p === 'camera') out.camera = { exercise: 'pushups', reps: 100, ...given.camera };
    if (p === 'health') out.health = { metric: c.mode === 'count' ? 'distance' : 'steps', threshold: c.mode === 'count' ? 1000 : 10_000, ...given.health };
    if (p === 'photo') out.photo = { instructions: 'Show today’s progress clearly', ...given.photo };
    if (p === 'reading') {
      if (!given.reading) throw new AppError('invalid_verification', 'Upload the book and set the pages for each day.');
      if (c.mode !== 'days') throw new AppError('invalid_verification', 'Reading challenges run day by day.');
      if (given.reading.plan.length !== c.duration) throw new AppError('invalid_verification', `The reading plan has ${plural(given.reading.plan.length, 'day')} but the challenge runs ${plural(c.duration, 'day')}. Set pages for every day.`);
      if (given.reading.questions && given.reading.questions.length !== c.duration) {
        throw new AppError('invalid_verification', `Questions are set for ${plural(given.reading.questions.length, 'day')} but the challenge runs ${plural(c.duration, 'day')}. Write questions for every day.`);
      }
      out.reading = given.reading;
    }
  }
  const sched = out.leetcode?.schedule;
  if (sched && c.mode === 'days' && sched.length !== c.duration) {
    throw new AppError('invalid_verification', `The problem list has ${plural(sched.length, 'day')} but the challenge runs ${plural(c.duration, 'day')}. Add problems for every day.`);
  }
  if (given.criteria) {
    // Photo-checked rules are judged by reviewers from the daily photo, so the challenge needs one.
    if (given.criteria.some((r) => r.check === 'photo') && !c.providers.includes('photo')) {
      throw new AppError('invalid_verification', 'Rules checked by photo need Photo proof as one of the verification methods.');
    }
    out.criteria = given.criteria;
  }
  return out;
}

/** Mirrors the create flow: higher stakes or big sponsor pools need stronger accounts (PRD §11). */
function levelFor(topStakeUsd: number, poolUsd: number): VerificationLevel {
  if (topStakeUsd === 0 && poolUsd === 0) return 'Basic';
  if (topStakeUsd > 50 || poolUsd >= 5000) return 'Enhanced';
  return 'Verified user';
}

function slugify(title: string) {
  return (
    title
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'challenge'
  );
}

/** Fewest people a challenge needs before it can show as trending. */
const TRENDING_MIN = 5;

/** Challenges shorter than this many days allow only one free strike and a one-day freeze. */
const SHORT_CHALLENGE_DAYS = 7;

@Injectable()
export class ChallengesService {
  constructor(
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(ChallengeRule) private readonly rules: Repository<ChallengeRule>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Organization) private readonly orgs: Repository<Organization>,
    @InjectRepository(OrgMember) private readonly members: Repository<OrgMember>,
    @InjectRepository(ConnectedAccount) private readonly connections: Repository<ConnectedAccount>,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly credits: CreditsService,
    private readonly events: EventEmitter2,
    @InjectRepository(ReadingBook) private readonly books: Repository<ReadingBook>,
    @InjectRepository(SponsorContribution) private readonly sponsorRows: Repository<SponsorContribution>,
    private readonly joinRequests: JoinRequestsService,
  ) {}

  // ---------- creation (PRD §8) ----------

  /**
   * Every rule-bearing field of a challenge from the create form, validated. Shared by create and
   * by edits made before anyone joins, so both follow exactly the same rules.
   */
  private async fieldsFrom(dto: CreateChallengeDto, user: User) {
    const limits = await this.settings.limits();
    const structures = await this.settings.structures();
    const preset = structures.find((s) => s.key === dto.preset);
    if (!preset) throw new AppError('invalid_structure', 'Choose one of the approved strike structures.');

    const tz = dto.timezone ?? user.timezone;
    const startsAt = zonedMidnight(dto.start, tz);
    if (startsAt.getTime() < Date.now() + 2 * 3600_000) throw new AppError('start_too_soon', 'Pick a start date at least a few hours from now, so people have time to join.');
    if (startsAt.getTime() > Date.now() + 180 * DAY * 1000) throw new AppError('start_too_far', 'Pick a start date within the next six months.');
    if (dto.providers.includes('reading') && startsAt.getTime() < Date.now() + DAY * 1000) {
      throw new AppError('start_too_soon', 'Reading challenges have to be created at least a day before they start, so everyone can get the book ready. Pick a later start date.');
    }
    if (dto.duration > limits.maxDurationDays) throw new AppError('too_long', `Challenges can run for up to ${limits.maxDurationDays} days.`);

    // Stakes
    let stakeMin = 0n;
    let stakeMax = 0n;
    if (dto.stakeMode === 'fixed') {
      if (!dto.stake || dto.stake < 1) throw new AppError('invalid_stake', 'Set a stake of at least $1, or choose no stake.');
      stakeMin = stakeMax = toUnits(dto.stake);
    } else if (dto.stakeMode === 'range') {
      const [lo, hi] = dto.range ?? [0, 0];
      if (lo < 1 || hi <= lo) throw new AppError('invalid_stake', 'Set a range where the minimum is at least $1 and below the maximum.');
      stakeMin = toUnits(lo);
      stakeMax = toUnits(hi);
    }
    if (stakeMax > BigInt(limits.maxStakeUsd) * USDC) throw new AppError('invalid_stake', `Stakes are capped at ${limits.maxStakeUsd} credits per person for now.`);
    // Steam and Twitch need keys; until they're set those checks can't run, so don't take money on them.
    if (dto.providers.includes('steam') && !steamEnabled()) throw new AppError('provider_off', 'Steam checks aren’t switched on yet. Pick another way to check progress.');
    if (dto.providers.includes('twitch') && !twitchEnabled()) throw new AppError('provider_off', 'Twitch checks aren’t switched on yet. Pick another way to check progress.');
    // Health data is read by the mobile app, which isn't out yet.
    if (dto.providers.includes('health') && !healthEnabled()) throw new AppError('provider_off', 'Step and distance checks need the Stake-Sync mobile app, which is coming soon. Pick another way to check progress.');
    const credits = dto.currency === 'credits';
    // Bought credits are real money: they get the same caps and checks as USDC stakes.
    const bought = credits && dto.creditPool === 'bought';
    if (credits && dto.stakeMode === 'none') throw new AppError('invalid_stake', 'Credit challenges need a stake. Set one, or choose no stake without credits.');
    // Members confirm each other's days, so the money on the line stays small.
    if ((!credits || bought) && dto.providers.includes('friends') && stakeMax > FRIEND_CHECK_MAX_STAKE * USDC) {
      throw new AppError('invalid_stake', `Challenges checked by friends can have a stake of up to $${FRIEND_CHECK_MAX_STAKE}.`);
    }
    const pledge = toUnits(dto.pool ?? 0);
    // Sponsor pools are paid in bought credits. Welcome credits are play money, so their challenges have none.
    if (credits && !bought && pledge > 0n) throw new AppError('invalid_pool', 'Welcome-credit challenges don’t have sponsor pools. Switch to bought credits to add one.');
    if (pledge > 0n && dto.format === 'duel') throw new AppError('invalid_pool', '1-on-1s don’t have sponsor pools: the winner takes the other person’s stake.');
    if (pledge > BigInt(limits.maxSponsorUsd) * USDC) throw new AppError('invalid_pool', `Sponsor pools are capped at ${limits.maxSponsorUsd.toLocaleString('en')} credits.`);

    // Requirement
    const days = dto.mode === 'days';
    if (days && (!dto.required || dto.required > dto.duration)) throw new AppError('invalid_requirement', 'Required days must be between 1 and the challenge length.');
    if (!days && !dto.target) throw new AppError('invalid_requirement', 'Set a target to reach.');
    if (dto.freeze && !days) throw new AppError('invalid_freeze', 'Freezes only apply to day-by-day challenges.');
    const cfg = defaultConfig(dto);
    if (cfg.reading) await this.attachBook(cfg.reading, user.id);
    const primary = dto.providers[0];

    // Count mode maps onto the escrow as daily periods where only the final result is recorded,
    // and reaching the target is required. Strikes and freezes apply to day-by-day challenges.
    const asked = days ? dto.required! : dto.duration;
    // Challenges shorter than a week get at most one free strike and a one-day freeze.
    const short = dto.duration < SHORT_CHALLENGE_DAYS;
    const freeStrikes = days ? Math.min(short ? 1 : preset.freeStrikes, dto.duration - asked) : 0;
    // With no stake there is no penalty to pay, so a miss past the free strikes puts you out.
    // Raising the required days keeps the program's completion rule in step with that.
    const required = days && dto.stakeMode === 'none' ? dto.duration - freeStrikes : asked;
    const ladder = days ? ladderBps(preset.penalties) : [0, 0, 0];
    const freezePeriods = days && dto.freeze ? (short ? 1 : (dto.freezeDays ?? 2)) : 0;
    // Credit stakes never touch the escrow.
    const onChain = !credits && (dto.stakeMode !== 'none' || pledge > 0n);
    if (onChain && !realMoneyEnabled()) throw new AppError('real_money_off', REAL_MONEY_OFF, HttpStatus.FORBIDDEN);
    // The escrow program pays out group-style; winner-takes-all 1-on-1s settle off-chain, in credits.
    if (onChain && dto.format === 'duel') throw new AppError('duel_credits_only', '1-on-1s use credits for now. Switch the stake to credits, or make it a group challenge.', HttpStatus.FORBIDDEN);

    return {
      title: dto.title.trim(),
      summary: (dto.summary ?? dto.description.split(/(?<=\.)\s/)[0]).trim().slice(0, 160),
      description: dto.description.trim(),
      category: dto.category,
      providers: dto.providers,
      verificationConfig: cfg,
      // A 1 on 1 is always private and stops at two people, whatever else was sent.
      privacy: dto.format === 'duel' ? 'private' : dto.privacy,
      participantLimit: dto.format === 'duel' ? 2 : (dto.limit ?? null),
      stakeMode: dto.stakeMode,
      stakeMin,
      stakeMax,
      currency: credits ? 'credits' : 'usd',
      creditPool: bought ? 'bought' : 'welcome',
      sponsorPledge: pledge,
      mode: dto.mode,
      durationDays: dto.duration,
      periodSecs: DAY,
      periodCount: dto.duration,
      requiredPeriods: required,
      targetCount: days ? null : dto.target!,
      countUnit: days ? null : (dto.countUnit ?? defaultUnit(primary, cfg)),
      requirement: dto.requirement?.trim() || requirementText(primary, cfg, dto.mode, required, dto.duration, dto.target ?? 0),
      penaltyPreset: preset.key,
      freeStrikes,
      penaltiesBps: ladder,
      freezePeriods,
      disputeWindowSecs: (dto.disputeWindowHours ?? 48) * 3600,
      startsAt,
      joinBy: startsAt,
      endsAt: new Date(startsAt.getTime() + dto.duration * DAY * 1000),
      timezone: tz,
      difficulty: dto.difficulty ?? (dto.duration <= 14 ? 'Hard' : 'Steady'),
      verificationLevel: levelFor(credits && !bought ? 0 : Number(stakeMax / USDC), Number(pledge / USDC)),
      forfeitsToFinishers: dto.forfeits ?? true,
      chatEnabled: dto.chat ?? true,
      // Credits follow the same fee model as USDC (joining fee + platform share of forfeits).
      ...(await this.feesFor(credits && !onChain, dto.format === 'duel')),
      onChain,
      status: onChain ? 'pending_chain' : 'open',

    } satisfies Partial<Challenge>;
  }

  /** Fills in the book's title and length from the upload, and checks the plan fits the book. */
  private async attachBook(r: ReadingConfig, userId: string) {
    const book = await this.books.findOneBy({ id: r.bookId, ownerId: userId });
    if (!book) throw new AppError('invalid_verification', 'Upload the book again: we couldn’t find it.');
    const over = r.plan.findIndex(([, last]) => last > book.pageCount);
    if (over >= 0) throw new AppError('invalid_verification', `Day ${over + 1} goes past the last page (${book.pageCount}).`);
    if (r.quiz === 'ai' && book.textPages < Math.max(1, Math.floor(book.pageCount / 2))) {
      throw new AppError('invalid_verification', 'This book has little selectable text (it may be scanned), so AI can’t write its quizzes. Write the questions yourself.');
    }
    r.bookTitle = book.title;
    r.pageCount = book.pageCount;
  }

  async create(userId: string, dto: CreateChallengeDto) {
    if (dto.agreeToRules !== true) {
      throw new AppError('rules_not_accepted', 'Tick the box to confirm you agree to the challenge rules and the Terms of Service.');
    }
    const user = await this.users.findOneByOrFail({ id: userId });
    if (user.termsVersion !== TERMS_VERSION) await this.users.update({ id: userId }, { termsAcceptedAt: new Date(), termsVersion: TERMS_VERSION });
    if (user.status !== 'active') throw forbidden('Your account is under review, so you can’t create challenges right now.');
    if (!user.emailVerifiedAt) throw new AppError('email_unverified', 'Confirm your email before creating a challenge.', HttpStatus.FORBIDDEN);

    let org: Organization | null = null;
    if (dto.host !== 'me') {
      org = await this.orgs.findOneBy({ slug: dto.host });
      const m = org && (await this.members.findOneBy({ orgId: org.id, userId }));
      if (!org || !m || !['Owner', 'Admin'].includes(m.role)) throw forbidden('Only owners and admins can create challenges for this organization.');
      if (org.verification !== 'verified') throw forbidden(`${org.name} can create challenges once Stake-Sync verifies it. We usually reply within two working days.`);
    }
    if (dto.privacy === 'org' && !org) throw new AppError('invalid_privacy', 'Members-only challenges need an organization as the host.');

    const fields = await this.fieldsFrom(dto, user);
    await this.checkCreditPool(fields, userId, org);
    const c = this.challenges.create({
      ...fields,
      slug: await this.uniqueSlug(dto.title),
      creatorId: userId,
      orgId: org?.id ?? null,
      creatorAgreedAt: new Date(),
      inviteCode: await this.uniqueInvite(),
      rulesHash: '',
    });
    const { doc, hash } = rulesDocument(c, user.name, org?.name ?? null);
    c.rulesHash = hash;
    const saved = await this.challenges.save(c);
    await this.rules.save(this.rules.create({ challengeId: saved.id, doc, hash }));
    try {
      await this.fundCreditPool(saved, userId, org);
    } catch (e) {
      // Balance spent elsewhere since the check: don't leave a challenge whose pool was never paid.
      await this.rules.delete({ challengeId: saved.id });
      await this.challenges.delete({ id: saved.id });
      throw e;
    }
    // The escrow is created on Solana in the background (ChainWorker); no-money challenges are ready now.
    this.events.emit(fields.onChain ? 'challenge.needs_chain' : Events.ChallengeCreated, { challengeId: saved.id } satisfies ChallengeEvent);
    return this.view(saved, userId);
  }

  /** The organization fee on a credit sponsor pool: same rate as on-chain sponsorship. */
  private async creditPoolFee(pledge: bigint, org: Organization | null) {
    return org ? (pledge * BigInt((await this.settings.fees()).orgSponsorBps ?? 500)) / 10_000n : 0n;
  }

  /** Before saving: a bought-credit sponsor pool must be covered by the publisher's bought credits. */
  private async checkCreditPool(c: Pick<Challenge, 'currency' | 'creditPool' | 'sponsorPledge'>, userId: string, org: Organization | null) {
    if (c.currency !== 'credits' || c.creditPool !== 'bought' || c.sponsorPledge <= 0n) return;
    const need = c.sponsorPledge + (await this.creditPoolFee(c.sponsorPledge, org));
    const have = await this.credits.balance(userId, undefined, 'bought');
    if (have < need) {
      throw new AppError('insufficient_credits', `Sponsor pools are paid in bought credits. You need ${toUsd(need).toFixed(2)} and have ${toUsd(have).toFixed(2)}. Buy credits or lower the pool.`, HttpStatus.PAYMENT_REQUIRED);
    }
  }

  /**
   * Pays a bought-credit sponsor pool from the publisher's bought credits once the challenge is
   * saved. It goes to finishers at settlement, or back to the payer if the challenge is cancelled
   * or nobody finishes. Organizations pay their fee on top.
   */
  private async fundCreditPool(c: Challenge, userId: string, org: Organization | null) {
    if (c.currency !== 'credits' || c.creditPool !== 'bought' || c.sponsorPledge <= 0n || c.sponsorPool > 0n) return;
    const fee = await this.creditPoolFee(c.sponsorPledge, org);
    await this.credits.sponsor(userId, c.id, c.sponsorPledge, fee);
    c.sponsorPool = c.sponsorPledge;
    // Listed with later sponsorships, so the organization's Sponsorship page and the person's own list show it.
    // Only a listing: the credits are already paid, so a failure here must not undo the challenge.
    await this.sponsorRows
      .save(
        this.sponsorRows.create({ challengeId: c.id, sponsorUserId: userId, orgId: org?.id ?? null, wallet: 'credits', amount: c.sponsorPledge, fee, status: 'confirmed', signature: `sponsor:${c.id}`, feeStatus: fee > 0n ? 'paid' : 'none' }),
      )
      .catch((e: unknown) => new Logger('Challenges').warn(`Sponsor pool for ${c.id} paid but not listed: ${e instanceof Error ? e.message : e}`));
  }

  /**
   * Fees fixed on the challenge at creation, so later changes never touch rules people accepted.
   * The leave and freeze fees are charged in credits only; leaving a 1-on-1 has no leave fee.
   */
  private async feesFor(credits: boolean, duel: boolean) {
    const f = await this.settings.fees();
    return { feeBps: f.forfeitBps, joinFeeBps: f.joinBps, leaveFeeBps: credits && !duel ? f.leaveBps : 0, freezeFeeBps: credits ? f.freezeBps : 0 };
  }

  private async uniqueSlug(title: string) {
    const base = slugify(title);
    for (let i = 0; i < 20; i++) {
      const s = i === 0 ? base : `${base}-${randomCode(4).toLowerCase()}`;
      if (!(await this.challenges.existsBy({ slug: s }))) return s;
    }
    return `${base}-${Date.now().toString(36)}`;
  }

  private async uniqueInvite() {
    for (;;) {
      const code = randomCode(8);
      if (!(await this.challenges.existsBy({ inviteCode: code }))) return code;
    }
  }

  // ---------- reading ----------

  async bySlug(slug: string) {
    const c = await this.challenges.findOneBy({ slug });
    if (!c) throw notFound('challenge');
    return c;
  }

  /** Private and members-only challenges don't leak: unauthorised viewers get a 404. */
  async canView(c: Challenge, viewerId?: string, code?: string) {
    if (c.privacy === 'public') return true;
    if (code && code.toUpperCase() === c.inviteCode) return true;
    if (!viewerId) return false;
    if (c.creatorId === viewerId) return true;
    if (await this.participants.existsBy({ challengeId: c.id, userId: viewerId })) return true;
    // Asked to join and the host said yes.
    if (await this.joinRequests.approvedFor(c.id, viewerId)) return true;
    if (c.orgId && (await this.members.existsBy({ orgId: c.orgId, userId: viewerId }))) {
      if (c.privacy === 'org') return true;
      const m = await this.members.findOneBy({ orgId: c.orgId, userId: viewerId });
      return ['Owner', 'Admin', 'Moderator'].includes(m!.role);
    }
    return false;
  }

  async canManage(c: Challenge, userId: string) {
    if (c.creatorId === userId) return true;
    if (!c.orgId) return false;
    const m = await this.members.findOneBy({ orgId: c.orgId, userId });
    return Boolean(m && ['Owner', 'Admin'].includes(m.role));
  }

  async visible(slug: string, viewerId?: string, code?: string) {
    const c = await this.bySlug(slug);
    if (!(await this.canView(c, viewerId, code))) throw notFound('challenge');
    return c;
  }

  async view(c: Challenge, viewerId?: string) {
    const [creator, org, manage, member] = await Promise.all([
      this.users.findOneByOrFail({ id: c.creatorId }),
      c.orgId ? this.orgs.findOneBy({ id: c.orgId }) : null,
      viewerId ? this.canManage(c, viewerId) : false,
      viewerId ? this.participants.existsBy({ challengeId: c.id, userId: viewerId }) : false,
    ]);
    return challengeView(c, creator, org, { hostView: manage, showInvite: manage || (member && c.privacy !== 'public') || c.privacy === 'public' });
  }

  async views(list: Challenge[]) {
    if (!list.length) return [];
    const orgIds = [...new Set(list.map((c) => c.orgId).filter((x): x is string => Boolean(x)))];
    const [users, orgs] = await Promise.all([
      this.users.findBy({ id: In([...new Set(list.map((c) => c.creatorId))]) }),
      orgIds.length ? this.orgs.findBy({ id: In(orgIds) }) : [],
    ]);
    // Finished challenges carry how many people won and lost, counted in one query.
    const endedIds = list.filter((c) => c.status === 'ended').map((c) => c.id);
    const tallies = endedIds.length
      ? await this.participants
          .createQueryBuilder('p')
          .select('p.challenge_id', 'id')
          .addSelect("COUNT(*) FILTER (WHERE p.status = 'completed')", 'won')
          .addSelect("COUNT(*) FILTER (WHERE p.status = 'failed')", 'lost')
          .where('p.challenge_id IN (:...ids)', { ids: endedIds })
          .groupBy('p.challenge_id')
          .getRawMany<{ id: string; won: string; lost: string }>()
      : [];
    return list.map((c) => {
      const view = challengeView(
        c,
        users.find((u) => u.id === c.creatorId)!,
        orgs.find((o) => o.id === c.orgId) ?? null,
        { showInvite: c.privacy === 'public' },
      );
      if (c.status !== 'ended') return view;
      const t = tallies.find((r) => r.id === c.id);
      return { ...view, results: { won: Number(t?.won ?? 0), lost: Number(t?.lost ?? 0) } };
    });
  }

  async detail(slug: string, viewerId?: string, code?: string) {
    const found = await this.bySlug(slug);
    // A private challenge you can't see yet: just enough to ask the host to let you in.
    if (!(await this.canView(found, viewerId, code))) {
      if (found.privacy !== 'private' || !['open', 'pending_chain'].includes(found.status)) throw notFound('challenge');
      const creator = await this.users.findOneByOrFail({ id: found.creatorId });
      return {
        locked: true as const,
        id: found.slug,
        title: found.title,
        category: found.category,
        durationDays: found.durationDays,
        startsAt: found.startsAt.toISOString(),
        creator: person(creator),
        request: await this.joinRequests.statusFor('challenge', found.id, viewerId),
      };
    }
    const c = found;
    // Everything else about the page is independent, so it loads in one round trip.
    const [creator, org, me, manage] = await Promise.all([
      this.users.findOneByOrFail({ id: c.creatorId }),
      c.orgId ? this.orgs.findOneBy({ id: c.orgId }) : null,
      viewerId ? this.participants.findOneBy({ challengeId: c.id, userId: viewerId }) : null,
      viewerId ? this.canManage(c, viewerId) : false,
    ]);
    const view = challengeView(c, creator, org, { hostView: manage, showInvite: manage || (Boolean(me) && c.privacy !== 'public') || c.privacy === 'public' });
    return { ...view, joined: Boolean(me && me.status !== 'pending'), joinPending: me?.status === 'pending', canManage: manage };
  }

  async rulesFor(slug: string, viewerId?: string, code?: string) {
    const c = await this.visible(slug, viewerId, code);
    const r = await this.rules.findOneByOrFail({ challengeId: c.id });
    return { hash: r.hash, document: JSON.parse(r.doc) as unknown, raw: r.doc };
  }

  /** Marketplace search and filters (PRD §6). Shows public challenges plus your organizations'. */
  async list(q: ListChallengesQuery, viewerId?: string) {
    const qb = this.challenges.createQueryBuilder('c').where('c.moderation_hold IS NULL');
    qb.andWhere(
      new Brackets((w) => {
        w.where("c.privacy = 'public'");
        // Your organizations' challenges, checked in the same query.
        if (viewerId) w.orWhere("(c.privacy = 'org' AND c.org_id IN (SELECT m.org_id FROM org_members m WHERE m.user_id = :viewer))", { viewer: viewerId });
        // Creators always see their own challenges, private ones included; nobody else finds those here.
        if (viewerId) w.orWhere('c.creator_id = :viewer', { viewer: viewerId });
      }),
    );
    if (q.privacy) qb.andWhere('c.privacy = :privacy', { privacy: q.privacy });
    const status = q.status ?? null;
    if (status === 'open') qb.andWhere("c.status IN ('open', 'pending_chain')");
    else if (status) qb.andWhere('c.status = :status', { status });
    else qb.andWhere("c.status IN ('open', 'live', 'pending_chain')");
    if (q.q) qb.andWhere('(c.title ILIKE :q OR c.summary ILIKE :q OR c.requirement ILIKE :q)', { q: `%${q.q.replace(/[%_]/g, '')}%` });
    if (q.category) qb.andWhere('c.category = :category', { category: q.category });
    if (q.provider) qb.andWhere(':provider = ANY(c.providers)', { provider: q.provider });
    if (q.stakeMin !== undefined) qb.andWhere('c.stake_max >= :smin', { smin: toUnits(q.stakeMin).toString() });
    if (q.stakeMax !== undefined) qb.andWhere('c.stake_min <= :smax', { smax: toUnits(q.stakeMax).toString() });
    if (q.rewardMin !== undefined) qb.andWhere('GREATEST(c.sponsor_pool, c.sponsor_pledge) >= :rmin', { rmin: toUnits(q.rewardMin).toString() });
    if (q.durationMin) qb.andWhere('c.duration_days >= :dmin', { dmin: q.durationMin });
    if (q.durationMax) qb.andWhere('c.duration_days <= :dmax', { dmax: q.durationMax });
    if (q.difficulty) qb.andWhere('c.difficulty = :difficulty', { difficulty: q.difficulty });
    if (q.participantsMin) qb.andWhere('c.participant_count >= :pmin', { pmin: q.participantsMin });
    if (q.org) qb.innerJoin(Organization, 'o', 'o.id = c.org_id AND o.slug = :org', { org: q.org });

    // Trending needs real pull, not just being the newest or only challenge.
    if (q.sort === 'trending') qb.andWhere('c.participant_count >= :trendMin', { trendMin: TRENDING_MIN });
    switch (q.sort) {
      case 'starting':
        qb.orderBy('c.join_by', 'ASC');
        break;
      case 'reward':
        qb.orderBy('GREATEST(c.sponsor_pool, c.sponsor_pledge)', 'DESC');
        break;
      case 'new':
        qb.orderBy('c.created_at', 'DESC');
        break;
      case 'participants':
        qb.orderBy('c.participant_count', 'DESC');
        break;
      default:
        qb.addSelect(
          (sq) => sq.select('COUNT(*)').from(Participant, 'p').where("p.challenge_id = c.id AND p.created_at > now() - interval '7 days'"),
          'recent_joins',
        ).orderBy('recent_joins', 'DESC').addOrderBy('c.participant_count', 'DESC');
    }
    const limit = q.limit ?? 24;
    // The page and the total in parallel (getManyAndCount runs them one after the other).
    const [rows, total] = await Promise.all([qb.clone().take(limit).skip(q.offset ?? 0).getMany(), qb.clone().getCount()]);
    return { items: await this.views(rows), total, limit, offset: q.offset ?? 0 };
  }

  /** Home sections (PRD §6). */
  async discover(viewerId?: string) {
    const base = { status: 'open' } as const;
    const [trending, starting, sponsored] = await Promise.all([
      this.list({ ...base, sort: 'trending', limit: 8 }, viewerId),
      this.list({ status: 'open', sort: 'starting', limit: 8 }, viewerId),
      this.list({ rewardMin: 1, sort: 'reward', limit: 8 }, viewerId),
    ]);
    let recommended = trending.items;
    if (viewerId) {
      const [user, conns, joined] = await Promise.all([
        this.users.findOneByOrFail({ id: viewerId }),
        this.connections.findBy({ userId: viewerId }),
        this.participants.findBy({ userId: viewerId }),
      ]);
      const joinedIds = new Set(joined.map((p) => p.challengeId));
      const providers = conns.map((c) => c.provider as string);
      const qb = this.challenges
        .createQueryBuilder('c')
        .where("c.privacy = 'public' AND c.status IN ('open', 'pending_chain') AND c.moderation_hold IS NULL");
      if (user.interests.length || providers.length) {
        qb.andWhere(
          new Brackets((w) => {
            if (user.interests.length) w.orWhere('c.category IN (:...cats)', { cats: user.interests });
            if (providers.length) w.orWhere('c.providers && :providers', { providers });
          }),
        );
      }
      const rows = (await qb.orderBy('c.participant_count', 'DESC').take(20).getMany()).filter((c) => !joinedIds.has(c.id)).slice(0, 8);
      if (rows.length) recommended = await this.views(rows);
    }
    const categories = await this.challenges
      .createQueryBuilder('c')
      .select('c.category', 'category')
      .addSelect('COUNT(*)::int', 'count')
      .where("c.privacy = 'public' AND c.status IN ('open', 'live') AND c.moderation_hold IS NULL")
      .groupBy('c.category')
      .getRawMany<{ category: string; count: number }>();
    return { trending: trending.items, startingSoon: starting.items, sponsored: sponsored.items, recommended, categories };
  }

  /** Invite codes from the join-code box: a challenge or an organization. */
  async resolveInvite(code: string) {
    const normalized = code.trim().toUpperCase();
    const c = await this.challenges.findOneBy({ inviteCode: normalized });
    if (c && c.status !== 'cancelled') return { kind: 'challenge' as const, id: c.slug, title: c.title, code: normalized };
    const o = await this.orgs.findOneBy({ inviteCode: normalized });
    if (o && o.verification !== 'rejected') return { kind: 'org' as const, slug: o.slug, name: o.name, code: normalized };
    throw new AppError('invalid_code', "That code doesn't match a challenge or organization. Check it with whoever shared it.", HttpStatus.NOT_FOUND);
  }

  // ---------- managing ----------

  /**
   * Invites people by username. Hosts can always invite; people in the challenge can invite
   * friends too. Each person gets a notification and an email with the invite link.
   */
  async inviteUsers(userId: string, slug: string, handles: string[]) {
    const c = await this.bySlug(slug);
    const manage = await this.canManage(c, userId);
    if (!manage && !(await this.participants.existsBy({ challengeId: c.id, userId }))) throw forbidden('Join this challenge to invite people.');
    if (!['pending_chain', 'open', 'live'].includes(c.status)) throw new AppError('closed', 'This challenge isn’t open for new people.', HttpStatus.CONFLICT);
    const wanted = [...new Set(handles.map((h) => h.trim().toLowerCase().replace(/^@/, '')).filter(Boolean))].slice(0, 20);
    const inviter = await this.users.findOneByOrFail({ id: userId });
    const found = wanted.length ? await this.users.findBy({ handle: In(wanted), status: 'active' }) : [];
    for (const u of found.filter((u) => u.id !== userId)) {
      await this.notifications.notify(u.id, {
        kind: 'activity',
        title: `${inviter.name} invited you to ${c.title}`,
        body: `${c.requirement}. Starts ${c.startsAt.toUTCString().slice(0, 16)}. See the rules and decide if you’re in.`,
        href: `/i/${c.inviteCode}`,
        email: true,
        emailAction: 'See the challenge',
        dedupeKey: `invite:${c.id}:${u.id}`,
      });
    }
    return { invited: found.filter((u) => u.id !== userId).map((u) => u.handle), notFound: wanted.filter((h) => !found.some((u) => u.handle === h)) };
  }

  /**
   * Changes any setting while nobody has joined and before the start. The rules document and
   * hash are rebuilt, and if an escrow exists it's cancelled and a new one created with the new
   * rules (the same link and invite code keep working). Once someone joins, the rules are locked.
   */
  async edit(userId: string, slug: string, dto: CreateChallengeDto) {
    const c = await this.bySlug(slug);
    if (!(await this.canManage(c, userId))) throw forbidden();
    if (!['pending_chain', 'open'].includes(c.status) || c.startsAt <= new Date()) {
      throw new AppError('rules_locked', 'This challenge has started, so its rules are locked.', HttpStatus.CONFLICT);
    }
    if (await this.participants.existsBy({ challengeId: c.id })) {
      throw new AppError('rules_locked', 'Someone has joined, so the rules are locked for everyone. You can still edit the description and banner.', HttpStatus.CONFLICT);
    }
    if (c.sponsorPool > 0n) {
      throw new AppError('rules_locked', 'A sponsor pool is already paid in under these rules. Cancel this challenge (the pool comes back) and create a new one to change them.', HttpStatus.CONFLICT);
    }
    const user = await this.users.findOneByOrFail({ id: c.creatorId });
    const org = c.orgId ? await this.orgs.findOneBy({ id: c.orgId }) : null;
    if (dto.privacy === 'org' && !org) throw new AppError('invalid_privacy', 'Members-only challenges need an organization as the host.');
    const oldEscrow = c.challengePda;
    const fields = await this.fieldsFrom(dto, user);
    await this.checkCreditPool(fields, userId, org);
    Object.assign(c, fields);
    // A new escrow gets a new on-chain id; the old one is cancelled in the background.
    Object.assign(c, { chainId: null, challengePda: null, vaultPda: null, createSig: null });
    const { doc, hash } = rulesDocument(c, user.name, org?.name ?? null);
    c.rulesHash = hash;
    const saved = await this.challenges.save(c);
    await this.rules.update({ challengeId: saved.id }, { doc, hash });
    await this.fundCreditPool(saved, userId, org);
    await this.audit.log(userId, 'Edited challenge rules', c.title, 'before anyone joined');
    if (oldEscrow) this.events.emit('challenge.escrow_replaced', { challengeId: saved.id, oldEscrow });
    if (saved.onChain) this.events.emit('challenge.needs_chain', { challengeId: saved.id } satisfies ChallengeEvent);
    return this.view(saved, userId);
  }

  async update(userId: string, slug: string, dto: { summary?: string; chat?: boolean; limit?: number | null }) {
    const c = await this.bySlug(slug);
    if (!(await this.canManage(c, userId))) throw forbidden();
    // Rules are locked into the escrow; only the summary, banner, chat setting and spots can change (PRD §7).
    if (dto.limit !== undefined && dto.limit !== c.participantLimit) await this.addSpots(userId, c, dto.limit);
    if (dto.summary !== undefined) c.summary = dto.summary.trim();
    const chatChanged = dto.chat !== undefined && dto.chat !== c.chatEnabled;
    if (dto.chat !== undefined) c.chatEnabled = dto.chat;
    await this.challenges.save(c);
    // People with the chat open see it switch off (or back on) straight away.
    if (chatChanged) this.events.emit('community.live', { room: `challenge:${c.id}`, event: 'chat_settings', payload: { enabled: c.chatEnabled } });
    return this.view(c, userId);
  }

  /**
   * Opens more spots after people have joined. Only ever more room: nobody's place or terms
   * change, so it's the one rule the host may still touch. The rules document is rebuilt with
   * the new limit, so people joining from now on accept the version that says it.
   */
  private async addSpots(userId: string, c: Challenge, limit: number | null) {
    if (isDuel(c)) throw new AppError('duel_fixed', 'A 1-on-1 is always two people. Make a group challenge to have more.', HttpStatus.CONFLICT);
    if (c.status !== 'open' || new Date() >= c.joinBy) throw new AppError('join_closed', 'Joining has closed, so the number of spots can’t change.', HttpStatus.CONFLICT);
    // The escrow program checks the limit itself and has no way to change it.
    if (c.onChain) throw new AppError('spots_locked', 'The escrow holds this challenge’s spot limit, so it can’t change. Invite people from a new challenge instead.', HttpStatus.CONFLICT);
    if (c.participantLimit === null) throw new AppError('no_limit', 'This challenge already has no limit on spots.', HttpStatus.CONFLICT);
    if (limit !== null && limit < c.participantLimit) {
      throw new AppError('spots_only_up', `Spots can only go up. It has ${c.participantLimit} now; choose more, or no limit.`, HttpStatus.CONFLICT);
    }
    const { maxParticipants } = await this.settings.limits();
    if (limit !== null && limit > maxParticipants) throw new AppError('too_many_spots', `Challenges can have up to ${maxParticipants.toLocaleString('en')} people.`);
    const before = c.participantLimit;
    const oldHash = c.rulesHash;
    c.participantLimit = limit;
    const user = await this.users.findOneByOrFail({ id: c.creatorId });
    const org = c.orgId ? await this.orgs.findOneBy({ id: c.orgId }) : null;
    const { doc, hash } = rulesDocument(c, user.name, org?.name ?? null);
    c.rulesHash = hash;
    await this.challenges.save(c);
    await this.rules.update({ challengeId: c.id }, { doc, hash });
    await this.audit.log(userId, 'Added spots', c.title, `${before} to ${limit ?? 'no limit'}; rules ${oldHash.slice(0, 12)} to ${hash.slice(0, 12)}`);
  }

  async setBanner(userId: string, slug: string, file: Buffer) {
    const c = await this.bySlug(slug);
    if (!(await this.canManage(c, userId))) throw forbidden();
    const img = await (await openImage(file)).rotate().resize(1600, 640, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
    c.bannerUrl = this.storage.url(await this.storage.put('public/banners', img, 'image/webp'));
    await this.challenges.save(c);
    return this.view(c, userId);
  }

  /** Before it starts, the host can call it off. Everyone gets their full stake back. */
  async cancel(userId: string | null, slug: string, reason: string, byAdmin = false) {
    const c = await this.bySlug(slug);
    if (!byAdmin && !(await this.canManage(c, userId!))) throw forbidden();
    if (!['pending_chain', 'open'].includes(c.status) || c.startsAt <= new Date()) {
      throw new AppError('too_late_to_cancel', 'This challenge has started, so it can’t be cancelled. It will settle under its rules.', HttpStatus.CONFLICT);
    }
    const wasOnChain = c.onChain && c.status === 'open';
    c.status = 'cancelled';
    await this.challenges.save(c);
    if (byAdmin) await this.audit.log(userId, 'Cancelled challenge', c.title, reason);
    const ps = await this.participants.findBy({ challengeId: c.id });
    const anyStake = ps.some((p) => p.stake > 0n);
    // Credit stakes go straight back; no wallet involved.
    if (c.currency === 'credits') {
      for (const p of ps.filter((x) => x.status === 'active' || x.status === 'pending')) {
        // A pending join only took credits if its stake entry exists.
        if (p.status === 'pending' && !(await this.credits.staked(`stake:${p.id}`))) continue;
        // Stake and joining fee both come back, as with the escrow.
        if (p.stake + p.joinFee > 0n) await this.credits.add(p.userId, 'refund', p.stake + p.joinFee, `refund:${p.id}`, c.id, undefined, c.creditPool);
        await this.participants.update({ id: p.id }, { status: 'refunded', claimed: true });
      }
      // The sponsor pool, and any organization fee, go back to whoever paid them.
      if (c.sponsorPool > 0n) await this.credits.refundSponsor(c.id, true);
    }
    await this.notifications.notifyMany(
      ps.filter((p) => p.status !== 'pending').map((p) => p.userId),
      {
        kind: 'problem',
        title: `${c.title} was cancelled`,
        body: !anyStake
          ? 'It was cancelled before it started.'
          : c.currency === 'credits'
            ? 'Your credits are back in your balance.'
            : 'Your full stake is coming back. If you paid from your own wallet, open Wallet to collect it.',
        href: '/wallet',
        dedupeKey: `cancelled:${c.id}`,
        email: true,
      },
    );
    this.events.emit(Events.ChallengeCancelled, { challengeId: c.id, onChain: wasOnChain } as ChallengeEvent);
    return { cancelled: true };
  }

  /** Ranking signals: completion and consistency, never stake size (PRD §12). */
  /** Today's set LeetCode problems, or none when any new problem counts. */
  async todayProblems(slug: string, viewerId?: string, code?: string) {
    const c = await this.visible(slug, viewerId, code);
    const p = currentPeriod(c) ?? (c.startsAt > new Date() ? 0 : null);
    if (p === null || !c.verificationConfig.leetcode?.assigned) return { day: null, problems: [] };
    const slugs = (await assignedProblems(c, p).catch(() => null)) ?? [];
    const problems = await Promise.all(slugs.map((s) => leetcodeQuestion(s).catch(() => ({ slug: s, title: s, difficulty: 'Unknown', url: `https://leetcode.com/problems/${s}/` }))));
    return { day: p + 1, started: c.startsAt <= new Date(), problems };
  }

  async leaderboard(slug: string, viewerId?: string, code?: string) {
    const c = await this.visible(slug, viewerId, code);
    const rows = await this.participants
      .createQueryBuilder('p')
      .innerJoin(User, 'u', 'u.id = p.user_id')
      .select(['p.id AS id', 'p.user_id AS user_id', 'p.status AS status', 'p.verified_count AS verified', 'p.missed_count AS missed', 'p.progress AS progress', 'p.rank AS rank', 'p.previous_rank AS previous', 'p.activated_at AS activated'])
      .addSelect(['p.stake AS stake', 'p.penalty AS penalty', 'p.claimable AS claimable', 'p.left_at AS left_at', 'p.settled AS settled', 'p.completed AS done'])
      .addSelect(['u.name AS name', 'u.handle AS handle', 'u.hue AS hue', 'u.avatar_url AS avatar', "u.privacy->>'showOnLeaderboards' AS visible"])
      .where("p.challenge_id = :id AND p.status IN ('active', 'completed', 'failed')", { id: c.id })
      .getRawMany<{ id: string; user_id: string; verified: number; missed: number; progress: number; name: string; handle: string; hue: number; avatar: string | null; visible: string | null; previous: number | null; activated: Date | null; status: string; stake: string; penalty: string; claimable: string; left_at: Date | null; settled: boolean; done: boolean | null }>();
    const reached = c.mode === 'days' ? await reachedAt(this.participants.manager, c.id) : new Map<string, number>();
    const cmp = standingCompare(c.mode, reached);
    const ordered = rows
      .map((r) => ({ r, s: { id: r.id, verifiedCount: Number(r.verified), progress: Number(r.progress), missedCount: Number(r.missed), activatedAt: r.activated } }))
      .sort((a, b) => cmp(a.s, b.s))
      .slice(0, 500)
      .map((x) => x.r);
    const ended = c.status === 'ended';
    return ordered.map((r, i) => {
      const you = r.user_id === viewerId;
      const outcome = ended ? (r.status === 'completed' ? 'won' : r.status === 'failed' ? 'lost' : undefined) : undefined;
      const hidden = r.visible === 'false' && !you;
      return {
        rank: i + 1,
        person: hidden ? { name: 'Private member', handle: '', hue: 220, avatarUrl: null } : { name: r.name, handle: r.handle, hue: r.hue, avatarUrl: r.avatar },
        completed: c.mode === 'days' ? Number(r.verified) : Number(r.progress),
        consistency: Number(r.verified) + Number(r.missed) ? Math.round((Number(r.verified) / (Number(r.verified) + Number(r.missed))) * 100) : 100,
        movement: r.previous ? r.previous - (i + 1) : 0,
        // Once the challenge has paid out: who made it and who didn't.
        outcome,
        // What they came away with: winnings over their stake, or what they lost of it.
        amount: outcome ? toUsd(this.netResult(c, r, outcome)) : undefined,
        you: you || undefined,
      };
    });
  }

  /** Net result of a settled place: a winner's reward less penalties, a loser's lost stake as a negative. */
  private netResult(c: Challenge, r: { stake: string; penalty: string; claimable: string; left_at: Date | null; settled: boolean; done: boolean | null; missed: number }, outcome: 'won' | 'lost') {
    const p = { stake: BigInt(r.stake), claimable: BigInt(r.claimable), leftAt: r.left_at, settled: r.settled, completed: r.done, missedCount: Number(r.missed) };
    if (outcome === 'lost') return -stakeLost(c, p);
    // Credit and 1-on-1 payouts are recorded; otherwise it's the finisher's share less their penalties.
    return p.claimable > 0n ? p.claimable - p.stake : (c.rewardPerFinisher ?? 0n) - BigInt(r.penalty);
  }

  async participantsFor(slug: string, userId: string) {
    const c = await this.bySlug(slug);
    if (!(await this.canManage(c, userId))) throw forbidden();
    const rows = await this.participants.find({ where: { challengeId: c.id }, order: { activatedAt: 'ASC' } });
    const users = await this.users.findBy({ id: In(rows.map((r) => r.userId)) });
    return rows.map((p) => ({
      person: person(users.find((u) => u.id === p.userId)!),
      status: p.status,
      completed: p.verifiedCount,
      missed: p.missedCount,
      progress: p.progress,
      rank: p.rank,
      joinedAt: p.activatedAt?.toISOString() ?? null,
    }));
  }
}
