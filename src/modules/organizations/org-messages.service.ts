import { HttpStatus, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import { AppError, forbidden, notFound } from '../../common/errors.js';
import { person } from '../challenges/views.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { WordFilterService } from '../../core/word-filter.service.js';
import { User } from '../users/entities/user.entities.js';
import { OrgMember, OrgThread, OrgThreadMessage, Organization, type OrgRole } from './entities/organization.entities.js';

/** Who answers members' messages for the organization: the roles that can open its workspace. */
export const TEAM: OrgRole[] = ['Owner', 'Admin'];

const PAGE = 50;

/**
 * Private messages between an organization's team and one member at a time. The team shares one
 * inbox: any owner or admin can read and answer every conversation. Members see each
 * conversation as a chat with the organization, with the name of whoever on the team wrote.
 */
@Injectable()
export class OrgMessagesService {
  constructor(
    @InjectRepository(Organization) private readonly orgs: Repository<Organization>,
    @InjectRepository(OrgMember) private readonly members: Repository<OrgMember>,
    @InjectRepository(OrgThread) private readonly threads: Repository<OrgThread>,
    @InjectRepository(OrgThreadMessage) private readonly messages: Repository<OrgThreadMessage>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly notifications: NotificationsService,
    private readonly events: EventEmitter2,
    private readonly words: WordFilterService,
  ) {}

  private async org(slug: string) {
    const o = await this.orgs.findOneBy({ slug });
    if (!o || o.verification === 'rejected') throw notFound('organization');
    return o;
  }

  private async roleIn(orgId: string, userId: string) {
    return (await this.members.findOneBy({ orgId, userId }))?.role ?? null;
  }

  private async teamIds(orgId: string) {
    return (await this.members.findBy({ orgId, role: In(TEAM) })).map((m) => m.userId);
  }

  /** The thread and which side the viewer is on. Team wins when someone is both. */
  private async access(threadId: string, userId: string) {
    const t = await this.threads.findOneBy({ id: threadId });
    if (!t) throw notFound('conversation');
    const o = await this.orgs.findOneBy({ id: t.orgId });
    if (!o) throw notFound('conversation');
    const role = await this.roleIn(o.id, userId);
    if (role && TEAM.includes(role)) return { t, o, side: 'team' as const };
    if (t.memberId === userId) return { t, o, side: 'member' as const, role };
    throw notFound('conversation');
  }

  private threadView(t: OrgThread, o: Organization, member: User | undefined, side: 'team' | 'member') {
    const readAt = side === 'team' ? t.teamReadAt : t.memberReadAt;
    const fromOtherSide = side === 'team' ? !t.lastFromTeam : t.lastFromTeam;
    return {
      id: t.id,
      org: { name: o.name, slug: o.slug, hue: o.hue, avatarUrl: o.avatarUrl },
      member: member ? person(member) : null,
      last: { body: t.lastPreview, at: t.lastMessageAt.toISOString(), fromTeam: t.lastFromTeam },
      unread: fromOtherSide && (!readAt || readAt < t.lastMessageAt),
    };
  }

  private async messageViews(rows: OrgThreadMessage[], viewerId: string) {
    const authors = rows.length ? await this.users.findBy({ id: In([...new Set(rows.map((m) => m.authorId))]) }) : [];
    return rows.map((m) => {
      const a = authors.find((u) => u.id === m.authorId);
      return { id: m.id, body: m.body, at: m.createdAt.toISOString(), fromTeam: m.fromTeam, mine: m.authorId === viewerId, author: a ? person(a) : null };
    });
  }

  /** The team's inbox for one organization, most recent first. */
  async inbox(userId: string, slug: string) {
    const o = await this.org(slug);
    const role = await this.roleIn(o.id, userId);
    if (!role || !TEAM.includes(role)) throw forbidden('Only owners and admins can read the organization’s messages.');
    const rows = await this.threads.find({ where: { orgId: o.id }, order: { lastMessageAt: 'DESC' }, take: 200 });
    const people = rows.length ? await this.users.findBy({ id: In(rows.map((t) => t.memberId)) }) : [];
    return rows.map((t) => this.threadView(t, o, people.find((u) => u.id === t.memberId), 'team'));
  }

  /** Your conversations with organizations you're a member of, most recent first. */
  async mine(userId: string) {
    const rows = await this.threads.find({ where: { memberId: userId }, order: { lastMessageAt: 'DESC' }, take: 100 });
    if (!rows.length) return [];
    const [os, me] = await Promise.all([this.orgs.findBy({ id: In([...new Set(rows.map((t) => t.orgId))]) }), this.users.findOneBy({ id: userId })]);
    return rows.flatMap((t) => {
      const o = os.find((x) => x.id === t.orgId);
      return o && o.verification !== 'rejected' ? [this.threadView(t, o, me ?? undefined, 'member')] : [];
    });
  }

  /** How many conversations are waiting on you: as a member, plus each organization's team inbox you answer for. */
  async unreadCount(userId: string) {
    const teamOrgs = (await this.members.findBy({ userId, role: In(TEAM) })).map((m) => m.orgId);
    const q = this.threads
      .createQueryBuilder('t')
      .where('(t.member_id = :userId AND t.last_from_team AND (t.member_read_at IS NULL OR t.member_read_at < t.last_message_at))', { userId });
    if (teamOrgs.length) q.orWhere('(t.org_id IN (:...teamOrgs) AND NOT t.last_from_team AND (t.team_read_at IS NULL OR t.team_read_at < t.last_message_at))', { teamOrgs });
    return { unread: await q.getCount() };
  }

  /** One conversation, newest messages last. `before` pages back through older ones. Opening it marks it read. */
  async read(userId: string, threadId: string, before?: string) {
    const { t, o, side } = await this.access(threadId, userId);
    if (before && Number.isNaN(Date.parse(before))) before = undefined;
    const rows = await this.messages.find({
      where: { threadId: t.id, ...(before ? { createdAt: LessThan(new Date(before)) } : {}) },
      order: { createdAt: 'DESC' },
      take: PAGE,
    });
    if (!before) {
      const now = new Date();
      await this.threads.update({ id: t.id }, side === 'team' ? { teamReadAt: now } : { memberReadAt: now });
      if (side === 'team') t.teamReadAt = now;
      else t.memberReadAt = now;
    }
    const member = await this.users.findOneBy({ id: t.memberId });
    return {
      thread: this.threadView(t, o, member ?? undefined, side),
      side,
      // Whether you can still write here: the member must still belong to the organization.
      open: await this.members.existsBy({ orgId: o.id, userId: t.memberId }),
      messages: await this.messageViews(rows.reverse(), userId),
      more: rows.length === PAGE,
    };
  }

  /** The team writes to a member: opens the conversation the first time, then adds to it. */
  async writeToMember(userId: string, slug: string, handle: string, body: string) {
    const o = await this.org(slug);
    const role = await this.roleIn(o.id, userId);
    if (!role || !TEAM.includes(role)) throw forbidden('Only owners and admins can message members.');
    const target = await this.users.findOneBy({ handle: handle.toLowerCase().replace(/^@/, '') });
    if (!target || !(await this.members.existsBy({ orgId: o.id, userId: target.id }))) throw notFound('member');
    if (target.id === userId) throw new AppError('self_message', 'You can’t message yourself.', HttpStatus.BAD_REQUEST);
    const t = await this.threadFor(o.id, target.id);
    return this.add(t, o, userId, true, body);
  }

  /** A member writes to the organization's team. */
  async writeToTeam(userId: string, slug: string, body: string) {
    const o = await this.org(slug);
    const role = await this.roleIn(o.id, userId);
    if (!role) throw forbidden('Only members can message this organization.');
    if (TEAM.includes(role)) throw forbidden('You’re on this organization’s team. Use Messages in its workspace to write to members.');
    const t = await this.threadFor(o.id, userId);
    return this.add(t, o, userId, false, body);
  }

  /** A reply inside an existing conversation, from whichever side you're on. */
  async reply(userId: string, threadId: string, body: string) {
    const { t, o, side } = await this.access(threadId, userId);
    if (!(await this.members.existsBy({ orgId: o.id, userId: t.memberId }))) {
      throw forbidden(side === 'team' ? 'This person has left the organization.' : 'You’re no longer a member of this organization.');
    }
    return this.add(t, o, userId, side === 'team', body);
  }

  private async threadFor(orgId: string, memberId: string) {
    const found = await this.threads.findOneBy({ orgId, memberId });
    if (found) return found;
    await this.threads.createQueryBuilder().insert().values({ orgId, memberId, lastMessageAt: new Date(), lastPreview: '' }).orIgnore().execute();
    return this.threads.findOneByOrFail({ orgId, memberId });
  }

  private async add(t: OrgThread, o: Organization, authorId: string, fromTeam: boolean, raw: string) {
    const body = raw.trim();
    if (!body) throw new AppError('empty_message', 'Write a message first.', HttpStatus.BAD_REQUEST);
    await this.words.check(authorId, body, `${o.name} messages`);
    // Read state before this message: the other side gets a notification only if they were caught up,
    // so a run of messages buzzes once, not once per message.
    const otherReadAt = fromTeam ? t.memberReadAt : t.teamReadAt;
    const otherWasCaughtUp = !t.lastPreview || (fromTeam ? !t.lastFromTeam : t.lastFromTeam) || (!!otherReadAt && otherReadAt >= t.lastMessageAt);

    const m = await this.messages.save(this.messages.create({ threadId: t.id, authorId, fromTeam, body }));
    const patch = { lastMessageAt: m.createdAt, lastPreview: body.replace(/\s+/g, ' ').slice(0, 140), lastFromTeam: fromTeam, ...(fromTeam ? { teamReadAt: m.createdAt } : { memberReadAt: m.createdAt }) };
    await this.threads.update({ id: t.id }, patch);
    Object.assign(t, patch);

    const [view] = await this.messageViews([m], '');
    const team = await this.teamIds(o.id);
    const everyone = [...new Set([t.memberId, ...team])];
    for (const id of everyone) {
      this.events.emit('community.live', { room: `user:${id}`, event: 'org_message', payload: { threadId: t.id, org: o.slug, message: { ...view, mine: id === authorId } } });
    }

    if (otherWasCaughtUp) {
      const author = await this.users.findOneBy({ id: authorId });
      const preview = body.slice(0, 200);
      if (fromTeam) {
        await this.notifications.notify(t.memberId, { kind: 'message', title: `${o.name} sent you a message`, body: preview, href: `/messages/${t.id}`, dedupeKey: `org-msg:${m.id}` });
      } else {
        await this.notifications.notifyMany(
          team.filter((id) => id !== authorId),
          { kind: 'message', title: `${author?.name ?? 'A member'} messaged ${o.name}`, body: preview, href: `/org/${o.slug}/messages/${t.id}`, dedupeKey: `org-msg:${m.id}` },
        );
      }
    }

    const member = await this.users.findOneBy({ id: t.memberId });
    return { thread: this.threadView(t, o, member ?? undefined, fromTeam ? 'team' : 'member'), message: { ...view, mine: true } };
  }
}
