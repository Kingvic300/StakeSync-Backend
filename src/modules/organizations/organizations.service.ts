import { JoinRequestsService } from '../requests/join-requests.service.js';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { randomCode } from '../../common/crypto.js';
import { openImage } from '../../common/images.js';
import { PERMISSIONS } from '../../common/auth.js';
import { AppError, conflict, forbidden, notFound } from '../../common/errors.js';
import { toUsd } from '../../common/money.js';
import { AuditService } from '../../core/audit.service.js';
import { StorageService } from '../../core/storage.service.js';
import { WordFilterService } from '../../core/word-filter.service.js';
import { ChallengesService } from '../challenges/challenges.service.js';
import { Challenge, Participant } from '../challenges/entities/challenge.entities.js';
import { currentPeriod } from '../challenges/schedule.js';
import { person } from '../challenges/views.js';
import { CommunityService } from '../community/community.service.js';
import { MailService } from '../notifications/mail.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SponsorContribution } from '../payments/entities/payment.entities.js';
import { User } from '../users/entities/user.entities.js';
import { Verification } from '../verification/entities/verification.entities.js';
import { Announcement, OrgMember, Organization, type OrgKind, type OrgPlan, type OrgRole } from './entities/organization.entities.js';
import { keysetPage } from '../../common/cursor.js';

const MANAGE: OrgRole[] = ['Owner', 'Admin'];
const MODERATE: OrgRole[] = ['Owner', 'Admin', 'Moderator'];

const csv = (rows: (string | number | null)[][]) =>
  rows.map((r) => r.map((v) => (v === null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))).join(',')).join('\n');

@Injectable()
export class OrganizationsService {
  constructor(
    @InjectRepository(Organization) private readonly orgs: Repository<Organization>,
    @InjectRepository(OrgMember) private readonly members: Repository<OrgMember>,
    @InjectRepository(Announcement) private readonly announcements: Repository<Announcement>,
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Verification) private readonly verifications: Repository<Verification>,
    @InjectRepository(SponsorContribution) private readonly sponsors: Repository<SponsorContribution>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly challengesService: ChallengesService,
    private readonly community: CommunityService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly joinRequests: JoinRequestsService,
    config: ConfigService,
    private readonly words: WordFilterService,
  ) {
    this.adminUrl = (config.get<string>('adminUrl') ?? '').replace(/\/$/, '');
    this.appUrl = (config.get<string>('appUrl') ?? process.env.APP_URL ?? '').replace(/\/$/, '');
  }

  private readonly adminUrl: string;
  private readonly appUrl: string;
  private readonly log = new Logger('Organizations');

  private async bySlug(slug: string) {
    const o = await this.orgs.findOneBy({ slug });
    if (!o || o.verification === 'rejected') throw notFound('organization');
    return o;
  }

  private async role(orgId: string, userId?: string) {
    if (!userId) return null;
    return (await this.members.findOneBy({ orgId, userId }))?.role ?? null;
  }

  /** The organization and your role in it, in one query. */
  private async withRole(slug: string, userId: string) {
    const { entities, raw } = await this.orgs
      .createQueryBuilder('o')
      .leftJoin(OrgMember, 'm', 'm.org_id = o.id AND m.user_id = :userId', { userId })
      .addSelect('m.role', 'member_role')
      .where('o.slug = :slug', { slug })
      .getRawAndEntities<{ member_role: OrgRole | null }>();
    const o = entities[0];
    if (!o || o.verification === 'rejected') throw notFound('organization');
    return { o, role: raw[0]?.member_role ?? null };
  }

  private async require(slug: string, userId: string, allowed: OrgRole[]) {
    const { o, role } = await this.withRole(slug, userId);
    if (!role || !allowed.includes(role)) throw forbidden(`Only ${allowed.join(', ').toLowerCase()}s can do this.`);
    return { o, role };
  }

  /** Apply for an organization account. Stake-Sync verifies it before it can host challenges. */
  async create(userId: string, dto: { name: string; kind: OrgKind; about: string; website?: string; plan?: OrgPlan }) {
    const user = await this.users.findOneByOrFail({ id: userId });
    if (!user.emailVerifiedAt) throw new AppError('email_unverified', 'Confirm your email before creating an organization.', HttpStatus.FORBIDDEN);
    const base = dto.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'org';
    let slug = base;
    for (let i = 0; await this.orgs.existsBy({ slug }); i++) slug = `${base}-${randomCode(3).toLowerCase()}`;
    const o = await this.orgs.save(
      this.orgs.create({
        slug,
        name: dto.name.trim(),
        kind: dto.kind,
        about: dto.about.trim(),
        website: dto.website ?? null,
        plan: dto.plan ?? 'Community',
        hue: Math.floor(Math.random() * 360),
        inviteCode: randomCode(8),
        createdById: userId,
      }),
    );
    await this.members.save(this.members.create({ orgId: o.id, userId, role: 'Owner' }));
    await this.alertReviewers(o, user.name).catch((e) => this.log.warn(`Org review alert failed: ${e instanceof Error ? e.message : e}`));
    return this.view(o, userId);
  }

  /** Tell the admins who can approve organizations that one is waiting, in-app and by email. */
  private async alertReviewers(o: Organization, applicant: string) {
    const reviewers = await this.users.findBy({ adminRole: In([...PERMISSIONS.approve_orgs]) });
    if (!reviewers.length) return;
    await this.notifications.notifyMany(
      reviewers.map((u) => u.id),
      {
        kind: 'problem',
        title: `New organization to verify: ${o.name}`,
        body: `${applicant} applied for ${o.name} (${o.kind}). It can’t host challenges until it’s approved.`,
        href: `${this.adminUrl}/organizations`,
        dedupeKey: `org-review:${o.id}`,
        email: true,
        emailAction: 'Review in admin',
      },
    );
  }

  /** `knownRole`: the viewer's role when the caller already has it, to skip looking it up. */
  async view(o: Organization, viewerId?: string, knownRole?: OrgRole | null) {
    const [role, members, challenges, sponsored, request] = await Promise.all([
      knownRole !== undefined ? knownRole : this.role(o.id, viewerId),
      this.members.countBy({ orgId: o.id }),
      this.challenges.find({ where: { orgId: o.id }, order: { startsAt: 'DESC' }, select: { slug: true, title: true, startsAt: true, status: true, privacy: true } }),
      this.sponsors.createQueryBuilder('s').select('COALESCE(SUM(s.amount), 0)', 'sum').where("s.org_id = :id AND s.status = 'confirmed'", { id: o.id }).getRawOne<{ sum: string }>(),
      this.joinRequests.statusFor('org', o.id, viewerId),
    ]);
    return this.shape(o, role, members, challenges, BigInt(sponsored?.sum ?? '0'), request);
  }

  private shape(o: Organization, role: OrgRole | null | undefined, members: number, challenges: Pick<Challenge, 'slug' | 'title' | 'startsAt' | 'status' | 'privacy'>[], sponsored: bigint, request: string | null) {
    const visible = challenges.filter((c) => c.privacy === 'public' || role);
    return {
      slug: o.slug,
      name: o.name,
      kind: o.kind,
      person: { name: o.name, handle: o.slug, hue: o.hue, avatarUrl: o.avatarUrl },
      about: o.about,
      website: o.website,
      plan: o.plan,
      verification: o.verification,
      members,
      role: role ?? null,
      inviteCode: role ? o.inviteCode : undefined,
      /** Your request to join, when you're not a member: pending, approved or declined */
      request: role ? null : request,
      challenges: visible.map((c) => c.slug),
      // Enough to show on an invite or profile without another request.
      featured: visible.slice(0, 3).map((c) => ({ id: c.slug, title: c.title, startsAt: c.startsAt, status: c.status })),
      sponsored: toUsd(sponsored),
    };
  }

  async get(slug: string, viewerId?: string) {
    if (!viewerId) return this.view(await this.bySlug(slug));
    const { o, role } = await this.withRole(slug, viewerId);
    return this.view(o, viewerId, role);
  }

  async mine(userId: string) {
    const ms = await this.members.findBy({ userId });
    if (!ms.length) return [];
    const os = await this.orgs.findBy({ id: In(ms.map((m) => m.orgId)) });
    // Your role is already known from the membership, so each view skips that lookup.
    return Promise.all(os.filter((o) => o.verification !== 'rejected').map((o) => this.view(o, userId, ms.find((m) => m.orgId === o.id)!.role)));
  }

  /**
   * Every verified organization, for browsing and asking to join. Five queries in total, however
   * many there are, instead of four per organization.
   */
  async directory(viewerId?: string) {
    const os = await this.orgs.find({ where: { verification: 'verified' }, order: { createdAt: 'ASC' }, take: 200 });
    if (!os.length) return [];
    const ids = os.map((o) => o.id);
    const [counts, mine, requests, challenges, sums] = await Promise.all([
      this.members.createQueryBuilder('m').select('m.org_id', 'id').addSelect('COUNT(*)::int', 'n').where('m.org_id IN (:...ids)', { ids }).groupBy('m.org_id').getRawMany<{ id: string; n: number }>(),
      viewerId ? this.members.find({ where: { userId: viewerId, orgId: In(ids) }, select: { orgId: true, role: true } }) : [],
      this.joinRequests.statusesFor('org', ids, viewerId),
      this.challenges.find({ where: { orgId: In(ids) }, order: { startsAt: 'DESC' }, select: { orgId: true, slug: true, title: true, startsAt: true, status: true, privacy: true } }),
      this.sponsors
        .createQueryBuilder('s')
        .select('s.org_id', 'id')
        .addSelect('COALESCE(SUM(s.amount), 0)', 'sum')
        .where("s.org_id IN (:...ids) AND s.status = 'confirmed'", { ids })
        .groupBy('s.org_id')
        .getRawMany<{ id: string; sum: string }>(),
    ]);
    return os.map((o) =>
      this.shape(
        o,
        mine.find((m) => m.orgId === o.id)?.role ?? null,
        counts.find((x) => x.id === o.id)?.n ?? 0,
        challenges.filter((c) => c.orgId === o.id),
        BigInt(sums.find((x) => x.id === o.id)?.sum ?? '0'),
        requests.get(o.id) ?? null,
      ),
    );
  }

  async update(userId: string, slug: string, dto: { about?: string; website?: string | null; name?: string }) {
    const { o } = await this.require(slug, userId, MANAGE);
    if (dto.about !== undefined) o.about = dto.about.trim();
    if (dto.website !== undefined) o.website = dto.website;
    if (dto.name !== undefined) o.name = dto.name.trim();
    await this.orgs.save(o);
    return this.view(o, userId);
  }

  async setAvatar(userId: string, slug: string, file: Buffer) {
    const { o } = await this.require(slug, userId, MANAGE);
    const img = await (await openImage(file)).rotate().resize(256, 256, { fit: 'cover' }).webp({ quality: 85 }).toBuffer();
    o.avatarUrl = this.storage.url(await this.storage.put('public/orgs', img, 'image/webp'));
    await this.orgs.save(o);
    return this.view(o, userId);
  }

  // ---------- membership ----------

  async join(userId: string, code: string) {
    const o = await this.orgs.findOneBy({ inviteCode: code.trim().toUpperCase() });
    if (!o || o.verification === 'rejected') throw new AppError('invalid_code', "That invite code doesn't match an organization. Check it with whoever shared it.", HttpStatus.NOT_FOUND);
    if (!(await this.members.existsBy({ orgId: o.id, userId }))) await this.members.save(this.members.create({ orgId: o.id, userId, role: 'Member' }));
    return this.view(o, userId);
  }

  async leave(userId: string, slug: string) {
    const o = await this.bySlug(slug);
    const m = await this.members.findOneBy({ orgId: o.id, userId });
    if (!m) return;
    if (m.role === 'Owner' && (await this.members.countBy({ orgId: o.id, role: 'Owner' })) === 1) {
      throw conflict('last_owner', 'Make someone else an owner before you leave.');
    }
    await this.members.delete({ id: m.id });
  }

  async listMembers(userId: string, slug: string) {
    const { o, role } = await this.withRole(slug, userId);
    const [ms, orgChallenges] = await Promise.all([
      this.members.find({ where: { orgId: o.id }, order: { createdAt: 'ASC' } }),
      this.challenges.find({ where: { orgId: o.id }, select: { id: true } }),
    ]);
    if (!role) throw forbidden('Only members can see the member list.');
    const ids = ms.map((m) => m.userId);
    const [users, parts] = await Promise.all([
      ids.length ? this.users.findBy({ id: In(ids) }) : [],
      orgChallenges.length && ids.length ? this.participants.findBy({ challengeId: In(orgChallenges.map((c) => c.id)), userId: In(ids) }) : [],
    ]);
    return ms.map((m) => {
      const mine = parts.filter((p) => p.userId === m.userId && p.status !== 'pending');
      const finished = mine.filter((p) => p.completed !== null);
      return {
        person: person(users.find((u) => u.id === m.userId)!),
        role: m.role,
        joined: m.createdAt.toISOString().slice(0, 10),
        challenges: mine.length,
        completion: finished.length ? Math.round((finished.filter((p) => p.completed).length / finished.length) * 100) : null,
      };
    });
  }

  async setRole(userId: string, slug: string, handle: string, role: OrgRole) {
    const { o, role: mine } = await this.require(slug, userId, MANAGE);
    if ((role === 'Owner' || role === 'Admin') && mine !== 'Owner') throw forbidden('Only owners can make someone an owner or admin.');
    const target = await this.users.findOneBy({ handle: handle.toLowerCase() });
    const m = target && (await this.members.findOneBy({ orgId: o.id, userId: target.id }));
    if (!m) throw notFound('member');
    if (m.role === 'Owner' && role !== 'Owner' && (await this.members.countBy({ orgId: o.id, role: 'Owner' })) === 1) {
      throw conflict('last_owner', 'An organization needs at least one owner.');
    }
    if (m.role === 'Owner' && mine !== 'Owner') throw forbidden();
    await this.members.update({ id: m.id }, { role });
  }

  async removeMember(userId: string, slug: string, handle: string) {
    const { o, role: mine } = await this.require(slug, userId, MANAGE);
    const target = await this.users.findOneBy({ handle: handle.toLowerCase() });
    const m = target && (await this.members.findOneBy({ orgId: o.id, userId: target.id }));
    if (!m) throw notFound('member');
    if (m.role === 'Owner' || (m.role === 'Admin' && mine !== 'Owner')) throw forbidden('You can’t remove this member.');
    await this.members.delete({ id: m.id });
  }

  async rotateInvite(userId: string, slug: string) {
    const { o } = await this.require(slug, userId, MANAGE);
    o.inviteCode = randomCode(8);
    await this.orgs.save(o);
    return { inviteCode: o.inviteCode };
  }

  /** Direct invitations (PRD §13): existing members get a notification, emails get a link. */
  async invite(userId: string, slug: string, handles: string[], emails: string[]) {
    const { o } = await this.require(slug, userId, MANAGE);
    const inviter = await this.users.findOneByOrFail({ id: userId });
    const users = handles.length ? await this.users.findBy({ handle: In(handles.map((h) => h.toLowerCase().replace(/^@/, ''))) }) : [];
    for (const u of users) {
      await this.notifications.notify(u.id, {
        kind: 'announcement',
        title: `${inviter.name} invited you to ${o.name}`,
        body: `Join with code ${o.inviteCode}.`,
        href: `/join?code=${o.inviteCode}`,
        dedupeKey: `orginvite:${o.id}:${u.id}`,
      });
    }
    for (const e of emails.slice(0, 50)) {
      await this.mail.send(e, `${inviter.name} invited you to ${o.name} on Stake-Sync`, `${inviter.name} invited you to join ${o.name} on Stake-Sync, where people commit to goals and prove they follow through.`, {
        label: `Join ${o.name}`,
        href: `/join?code=${o.inviteCode}`,
      });
    }
    return { invited: users.length + Math.min(emails.length, 50) };
  }

  // ---------- dashboard (PRD §14) ----------

  async dashboard(userId: string, slug: string) {
    const { o, role } = await this.require(slug, userId, MODERATE);
    const challenges = await this.challenges.find({ where: { orgId: o.id }, order: { startsAt: 'DESC' } });
    const live = challenges.filter((c) => c.status === 'live' || c.status === 'settling');
    const liveIds = live.map((c) => c.id);
    // Everything below depends only on the challenge list, so it loads in one round trip.
    const [parts, org, views, verifiedDays] = await Promise.all([
      liveIds.length ? this.participants.findBy({ challengeId: In(liveIds), status: In(['active', 'completed', 'failed']) }) : [],
      this.view(o, userId, role),
      this.challengesService.views(challenges),
      // Verified results per challenge and day, for the last six days (one grouped query, not one per day).
      liveIds.length
        ? this.verifications
            .createQueryBuilder('v')
            .select('v.challenge_id', 'challengeId')
            .addSelect('v.period', 'period')
            .addSelect('COUNT(*)::int', 'n')
            .where("v.challenge_id IN (:...ids) AND v.state = 'verified'", { ids: liveIds })
            .groupBy('v.challenge_id')
            .addGroupBy('v.period')
            .getRawMany<{ challengeId: string; period: number; n: number }>()
        : [],
    ]);
    let onTrack = 0;
    let atRisk = 0;
    let out = 0;
    const riskyParts: { p: (typeof parts)[number]; c: Challenge }[] = [];
    for (const p of parts) {
      const c = live.find((x) => x.id === p.challengeId)!;
      const allowed = c.periodCount - c.requiredPeriods;
      if (p.status === 'failed' || p.missedCount > allowed) out++;
      else if (allowed - p.missedCount <= 1 || (c.freeStrikes > 0 && p.missedCount >= c.freeStrikes)) {
        atRisk++;
        if (riskyParts.length < 50) riskyParts.push({ p, c });
      } else onTrack++;
    }
    // People and their last verified day for the at-risk list, both in one round trip.
    const ids = riskyParts.map((r) => r.p.id);
    const [users, lastRows] = await Promise.all([
      riskyParts.length ? this.users.findBy({ id: In([...new Set(riskyParts.map((r) => r.p.userId))]) }) : [],
      ids.length
        ? this.verifications
            .createQueryBuilder('v')
            .select('DISTINCT ON (v.participant_id) v.participant_id', 'participantId')
            .addSelect('v.decided_at', 'decidedAt')
            .where("v.participant_id IN (:...ids) AND v.state = 'verified'", { ids })
            .orderBy('v.participant_id')
            .addOrderBy('v.period', 'DESC')
            .getRawMany<{ participantId: string; decidedAt: Date | null }>()
        : [],
    ]);
    const risky = riskyParts.map(({ p, c }) => {
      const last = lastRows.find((r) => r.participantId === p.id)?.decidedAt ?? null;
      return {
        person: person(users.find((u) => u.id === p.userId)!),
        challengeId: c.slug,
        strikesUsed: Math.min(p.missedCount, c.freeStrikes),
        lastVerified: last ? new Date(last).toISOString().slice(0, 10) : null,
      };
    });
    // Share of active participants verified on each of the last six days.
    const daily: number[] = [];
    for (let back = 6; back >= 1; back--) {
      let done = 0;
      let total = 0;
      for (const c of live) {
        const cur = currentPeriod(c);
        if (cur === null) continue;
        const period = cur - back;
        if (period < 0) continue;
        total += parts.filter((p) => p.challengeId === c.id && p.status === 'active').length;
        done += verifiedDays.find((r) => r.challengeId === c.id && Number(r.period) === period)?.n ?? 0;
      }
      daily.push(total ? Math.round((done / total) * 100) : 0);
    }
    return {
      org,
      stats: { active: parts.filter((p) => p.status === 'active').length, onTrack, atRisk, out, dailyCompletion: daily },
      challenges: views,
      atRisk: risky,
    };
  }

  async announce(userId: string, slug: string, body: string, challengeSlug?: string, pinned = false) {
    const { o } = await this.require(slug, userId, MODERATE);
    await this.words.check(userId, body, `${o.name} announcements`);
    let challenge: Challenge | null = null;
    if (challengeSlug) {
      challenge = await this.challenges.findOneBy({ slug: challengeSlug, orgId: o.id });
      if (!challenge) throw notFound('challenge');
    }
    // Everyone in the organization hears every announcement; a challenge's announcement also reaches
    // its participants who aren't members.
    const [orgMembers, challengeParticipants] = await Promise.all([
      this.members.findBy({ orgId: o.id }),
      challenge ? this.participants.findBy({ challengeId: challenge.id, status: 'active' }) : [],
    ]);
    const audience = [...new Set([...orgMembers.map((m) => m.userId), ...challengeParticipants.map((p) => p.userId)])];
    const a = await this.announcements.save(this.announcements.create({ orgId: o.id, challengeId: challenge?.id ?? null, authorId: userId, body: body.trim(), pinned, reach: audience.length }));
    if (challenge) await this.community.post(challenge.slug, userId, body, undefined, true);
    await this.notifications.notifyMany(
      audience.filter((id) => id !== userId),
      { kind: 'announcement', title: o.name, body: body.slice(0, 200), href: challenge ? `/c/${challenge.slug}` : `/orgs/${o.slug}`, dedupeKey: `announce:${a.id}` },
    );
    return { id: a.id, reach: audience.length };
  }

  async listAnnouncements(userId: string, slug: string) {
    const o = await this.bySlug(slug);
    if (!(await this.role(o.id, userId))) throw forbidden();
    const rows = await this.announcements.find({ where: { orgId: o.id }, order: { createdAt: 'DESC' }, take: 50 });
    const cs = rows.length ? await this.challenges.findBy({ id: In(rows.map((r) => r.challengeId).filter((x): x is string => Boolean(x))) }) : [];
    return rows.map((r) => ({ id: r.id, challengeId: cs.find((c) => c.id === r.challengeId)?.slug ?? null, body: r.body, at: r.createdAt.toISOString(), pinned: r.pinned, reach: r.reach }));
  }

  /** Confirmed contributions made on the organization's behalf, newest first. */
  async sponsorships(userId: string, slug: string) {
    const { o } = await this.require(slug, userId, MANAGE);
    const rows = await this.sponsors.find({ where: { orgId: o.id, status: 'confirmed' }, order: { createdAt: 'DESC' }, take: 200 });
    if (!rows.length) return [];
    const [cs, us] = await Promise.all([
      this.challenges.findBy({ id: In([...new Set(rows.map((r) => r.challengeId))]) }),
      this.users.findBy({ id: In([...new Set(rows.map((r) => r.sponsorUserId))]) }),
    ]);
    return rows.map((r) => {
      const c = cs.find((x) => x.id === r.challengeId)!;
      return {
        id: r.id,
        challengeId: c.slug,
        title: c.title,
        status: c.status,
        amount: toUsd(r.amount),
        by: person(us.find((u) => u.id === r.sponsorUserId)!),
        at: r.createdAt.toISOString(),
        reclaimed: r.reclaimed,
      };
    });
  }

  /** Results export (PRD §14): one row per participant. */
  async exportResults(userId: string, slug: string, challengeSlug: string) {
    const { o } = await this.require(slug, userId, MANAGE);
    const c = await this.challenges.findOneBy({ slug: challengeSlug, orgId: o.id });
    if (!c) throw notFound('challenge');
    const parts = await this.participants.find({ where: { challengeId: c.id, status: In(['active', 'completed', 'failed', 'refunded']) }, order: { rank: 'ASC' } });
    const users = parts.length ? await this.users.findBy({ id: In(parts.map((p) => p.userId)) }) : [];
    await this.audit.log(userId, 'Exported results', c.title, `Organization ${o.name}`);
    return {
      filename: `${c.slug}-results.csv`,
      body: csv([
        ['rank', 'name', 'username', 'status', 'days_completed', 'days_missed', 'progress', 'stake_usdc', 'penalty_usdc', 'payout_usdc', 'claimed'],
        ...parts.map((p) => {
          const u = users.find((x) => x.id === p.userId)!;
          return [p.rank, u.name, u.handle, p.status, p.verifiedCount, p.missedCount, p.progress, toUsd(p.stake), toUsd(p.penalty), toUsd(p.claimable), p.claimed ? 'yes' : 'no'];
        }),
      ]),
    };
  }

  // ---------- Stake-Sync admin ----------

  async adminList(opts: { cursor?: string; limit?: unknown } = {}) {
    const { rows: os, next } = await keysetPage(this.orgs.createQueryBuilder('o').where('TRUE'), { key: 'o.created_at', id: 'o.id', ...opts });
    const items = await Promise.all(
      os.map(async (o) => {
        // Viewed as an owner so private and members-only challenges count too.
        const v = await this.view(o, undefined, 'Owner');
        return {
          name: o.name,
          slug: o.slug,
          kind: o.kind,
          avatarUrl: o.avatarUrl,
          website: o.website,
          about: o.about,
          members: v.members,
          challenges: v.challenges.length,
          sponsored: v.sponsored,
          plan: o.plan,
          verification: o.verification === 'verified' ? 'Verified' : o.verification === 'pending' ? 'Pending' : 'Rejected',
          applied: o.createdAt.toISOString().slice(0, 10),
          hue: o.hue,
        };
      }),
    );
    return { items, next };
  }

  /** Everything an admin needs to judge or support an organization, in one read. */
  async adminDetail(slug: string) {
    const o = await this.orgs.findOneBy({ slug });
    if (!o) throw notFound('organization');
    const [memberRows, challenges, sponsorships, creator] = await Promise.all([
      this.members.find({ where: { orgId: o.id }, order: { createdAt: 'ASC' }, take: 500 }),
      this.challenges.find({ where: { orgId: o.id }, order: { startsAt: 'DESC' }, take: 200 }),
      this.sponsors.find({ where: { orgId: o.id, status: 'confirmed' }, order: { createdAt: 'DESC' }, take: 200 }),
      this.users.findOneBy({ id: o.createdById }),
    ]);
    const userIds = [...new Set([...memberRows.map((m) => m.userId), ...sponsorships.map((s) => s.sponsorUserId)])];
    const people = userIds.length ? await this.users.findBy({ id: In(userIds) }) : [];
    const who = (id: string) => people.find((u) => u.id === id);
    const order: Record<string, number> = { Owner: 0, Admin: 1, Moderator: 2, Member: 3 };
    const verification = o.verification === 'verified' ? 'Verified' : o.verification === 'pending' ? 'Pending' : 'Rejected';
    return {
      slug: o.slug,
      name: o.name,
      kind: o.kind,
      about: o.about,
      website: o.website,
      avatarUrl: o.avatarUrl,
      hue: o.hue,
      plan: o.plan,
      verification,
      verificationReason: o.verificationReason,
      createdAt: o.createdAt.toISOString(),
      inviteCode: o.inviteCode,
      publicUrl: this.appUrl ? `${this.appUrl}/orgs/${o.slug}` : null,
      createdBy: creator ? { name: creator.name, handle: creator.handle, email: creator.email } : null,
      members: memberRows
        .map((m) => {
          const u = who(m.userId);
          return { name: u?.name ?? 'Unknown', handle: u?.handle ?? '', email: u?.email ?? null, hue: u?.hue ?? 250, avatarUrl: u?.avatarUrl ?? null, role: m.role, joined: m.createdAt.toISOString() };
        })
        .sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9) || a.joined.localeCompare(b.joined)),
      challenges: challenges.map((c) => ({
        slug: c.slug,
        title: c.title,
        status: c.status,
        privacy: c.privacy,
        currency: c.currency,
        creditPool: c.currency === 'credits' ? c.creditPool : null,
        participants: c.participantCount,
        stake: c.stakeMode === 'none' ? 0 : toUsd(c.stakeMin),
        pool: toUsd(c.sponsorPool),
        startsAt: c.startsAt.toISOString(),
        url: this.appUrl ? `${this.appUrl}/c/${c.slug}` : null,
      })),
      sponsorships: sponsorships.map((s) => ({
        id: s.id,
        challenge: challenges.find((c) => c.id === s.challengeId)?.title ?? '',
        amount: toUsd(s.amount),
        fee: toUsd(s.fee),
        by: who(s.sponsorUserId)?.name ?? 'Unknown',
        at: s.createdAt.toISOString(),
        inCredits: s.wallet === 'credits',
        reclaimed: s.reclaimed,
      })),
      totals: {
        sponsored: toUsd(sponsorships.reduce((n, s) => n + s.amount, 0n)),
        fees: toUsd(sponsorships.reduce((n, s) => n + s.fee, 0n)),
        live: challenges.filter((c) => c.status === 'live' || c.status === 'open').length,
      },
    };
  }

  async decide(adminId: string, slug: string, approve: boolean, reason: string) {
    const o = await this.orgs.findOneBy({ slug });
    if (!o) throw notFound('organization');
    o.verification = approve ? 'verified' : 'rejected';
    o.verificationReason = reason;
    await this.orgs.save(o);
    await this.audit.log(adminId, approve ? 'Approved organization' : 'Rejected organization', o.name, reason);
    const owners = await this.members.findBy({ orgId: o.id, role: 'Owner' });
    await this.notifications.notifyMany(
      owners.map((m) => m.userId),
      {
        kind: 'announcement',
        title: approve ? `${o.name} is verified` : `${o.name} wasn't approved`,
        body: approve ? 'You can now create and sponsor challenges for your community.' : `${reason} You can reply to our email to appeal.`,
        href: `/orgs/${o.slug}`,
        dedupeKey: `orgdecision:${o.id}:${o.verification}`,
        email: true,
      },
    );
  }
}
