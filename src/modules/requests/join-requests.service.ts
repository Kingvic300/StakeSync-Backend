import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AppError, notFound } from '../../common/errors.js';
import { person } from '../challenges/views.js';
import { Challenge, Participant } from '../challenges/entities/challenge.entities.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { OrgMember, Organization } from '../organizations/entities/organization.entities.js';
import { User } from '../users/entities/user.entities.js';
import { JoinRequest } from './join-request.entity.js';

type Kind = JoinRequest['targetKind'];

@Injectable()
export class JoinRequestsService {
  constructor(
    @InjectRepository(JoinRequest) private readonly requests: Repository<JoinRequest>,
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Organization) private readonly orgs: Repository<Organization>,
    @InjectRepository(OrgMember) private readonly members: Repository<OrgMember>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly notifications: NotificationsService,
  ) {}

  /** Whether this person has been let into a private challenge. */
  approvedFor(challengeId: string, userId: string) {
    return this.requests.existsBy({ targetKind: 'challenge', targetId: challengeId, userId, status: 'approved' });
  }

  /** Their request for one target, for the page to show "Requested" or "Approved". */
  async statusFor(kind: Kind, targetId: string, userId?: string) {
    if (!userId) return null;
    const r = await this.requests.findOneBy({ targetKind: kind, targetId, userId });
    return r?.status ?? null;
  }

  /** The same, for many targets in one query (the organization directory). */
  async statusesFor(kind: Kind, targetIds: string[], userId?: string) {
    if (!userId || !targetIds.length) return new Map<string, JoinRequest['status']>();
    const rows = await this.requests.find({ where: { targetKind: kind, targetId: In(targetIds), userId }, select: { targetId: true, status: true } });
    return new Map(rows.map((r) => [r.targetId, r.status]));
  }

  private async target(kind: Kind, slug: string) {
    if (kind === 'challenge') {
      const c = await this.challenges.findOneBy({ slug });
      if (!c) throw notFound('challenge');
      return { id: c.id, title: c.title, href: `/c/${c.slug}`, c, o: null };
    }
    const o = await this.orgs.findOneBy({ slug });
    if (!o) throw notFound('organization');
    return { id: o.id, title: o.name, href: `/orgs/${o.slug}`, c: null, o };
  }

  /** Who decides: a challenge's host (or its org's owners and admins), or an org's owners and admins. */
  private async deciders(kind: Kind, t: { c: Challenge | null; o: Organization | null }) {
    const orgId = kind === 'challenge' ? t.c!.orgId : t.o!.id;
    const admins = orgId ? await this.members.findBy({ orgId, role: In(['Owner', 'Admin']) }) : [];
    return [...new Set([...(kind === 'challenge' ? [t.c!.creatorId] : []), ...admins.map((m) => m.userId)])];
  }

  async request(kind: Kind, slug: string, userId: string, message?: string) {
    const t = await this.target(kind, slug);
    if (kind === 'challenge') {
      const c = t.c!;
      if (c.privacy === 'public') throw new AppError('not_private', 'This challenge is open to everyone. Join it from its page.', HttpStatus.CONFLICT);
      if (!['open', 'pending_chain'].includes(c.status)) throw new AppError('join_closed', 'Joining has closed for this challenge.', HttpStatus.CONFLICT);
      if (await this.participants.existsBy({ challengeId: c.id, userId, status: In(['active', 'completed', 'failed']) })) throw new AppError('already_joined', 'You’re already in this challenge.', HttpStatus.CONFLICT);
    } else if (await this.members.existsBy({ orgId: t.id, userId })) {
      throw new AppError('already_member', 'You’re already a member.', HttpStatus.CONFLICT);
    }
    const existing = await this.requests.findOneBy({ targetKind: kind, targetId: t.id, userId });
    if (existing?.status === 'approved') return { status: existing.status };
    // A declined request can be sent again, once something has changed.
    const r = await this.requests.save(Object.assign(existing ?? this.requests.create({ targetKind: kind, targetId: t.id, userId }), { status: 'pending', message: message?.trim() || null, decidedById: null, decidedAt: null }));
    const who = await this.users.findOneByOrFail({ id: userId });
    for (const id of await this.deciders(kind, t)) {
      await this.notifications.notify(id, {
        kind: 'activity',
        title: `${who.name} asked to join ${t.title}`,
        body: r.message ? `“${r.message}”` : 'Approve or decline it from the requests list.',
        href: kind === 'challenge' ? `${t.href}?tab=requests` : `/org/${t.o!.slug}/members`,
        dedupeKey: `request:${r.id}:${r.updatedAt.getTime()}`,
      });
    }
    return { status: r.status };
  }

  async cancel(kind: Kind, slug: string, userId: string) {
    const t = await this.target(kind, slug);
    await this.requests.delete({ targetKind: kind, targetId: t.id, userId, status: 'pending' });
  }

  async pending(kind: Kind, slug: string, userId: string) {
    const t = await this.target(kind, slug);
    if (!(await this.deciders(kind, t)).includes(userId)) throw new AppError('forbidden', 'Only the host can see requests.', HttpStatus.FORBIDDEN);
    const rows = await this.requests.find({ where: { targetKind: kind, targetId: t.id, status: 'pending' }, order: { createdAt: 'ASC' }, take: 200 });
    const users = rows.length ? await this.users.findBy({ id: In(rows.map((r) => r.userId)) }) : [];
    return rows.map((r) => ({ id: r.id, message: r.message, at: r.createdAt.toISOString(), person: person(users.find((u) => u.id === r.userId)!) }));
  }

  async decide(id: string, userId: string, approve: boolean) {
    const r = await this.requests.findOneBy({ id });
    if (!r || r.status !== 'pending') throw new AppError('not_pending', 'This request was already handled.', HttpStatus.CONFLICT);
    const t =
      r.targetKind === 'challenge'
        ? await this.challenges.findOneByOrFail({ id: r.targetId }).then((c) => ({ id: c.id, title: c.title, href: `/c/${c.slug}`, c, o: null }))
        : await this.orgs.findOneByOrFail({ id: r.targetId }).then((o) => ({ id: o.id, title: o.name, href: `/orgs/${o.slug}`, c: null, o }));
    if (!(await this.deciders(r.targetKind, t)).includes(userId)) throw new AppError('forbidden', 'Only the host can decide requests.', HttpStatus.FORBIDDEN);
    await this.requests.update({ id }, { status: approve ? 'approved' : 'declined', decidedById: userId, decidedAt: new Date() });
    if (approve && r.targetKind === 'org' && !(await this.members.existsBy({ orgId: t.id, userId: r.userId }))) {
      await this.members.save(this.members.create({ orgId: t.id, userId: r.userId, role: 'Member' }));
    }
    await this.notifications.notify(r.userId, {
      kind: 'activity',
      title: approve ? (r.targetKind === 'challenge' ? `You can join ${t.title}` : `You’re in ${t.title}`) : `Your request for ${t.title} wasn’t accepted`,
      body: approve ? (r.targetKind === 'challenge' ? 'The host accepted your request. Open it to accept the rules and join.' : 'The organization accepted your request.') : 'The host decided not to let you in this time.',
      href: approve ? `${t.href}${r.targetKind === 'challenge' ? '?join=1' : ''}` : '/explore',
      dedupeKey: `request-decided:${r.id}`,
      email: approve,
    });
    return { status: approve ? 'approved' : 'declined' };
  }
}
