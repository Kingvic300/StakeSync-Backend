import { HttpStatus, Injectable } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, MoreThan, Repository } from 'typeorm';
import { AppError, conflict, forbidden, notFound } from '../../common/errors.js';
import { Events, type MessageEvent, type ReportedEvent } from '../../common/events.js';
import { openImage } from '../../common/images.js';
import { AuditService } from '../../core/audit.service.js';
import { StorageService } from '../../core/storage.service.js';
import { WordFilterService } from '../../core/word-filter.service.js';
import { ChallengesService } from '../challenges/challenges.service.js';
import { Challenge, Participant } from '../challenges/entities/challenge.entities.js';
import { person } from '../challenges/views.js';
import { OrgMember } from '../organizations/entities/organization.entities.js';
import { User } from '../users/entities/user.entities.js';
import { ChatMute, FeedItem, Message, MessageHide, Reaction, Report, type ReportThread } from './entities/community.entities.js';
import { decodeKey, encodeKey, pageLimit, stampSql } from '../../common/cursor.js';
/** The most messages a report's chat snapshot keeps (the newest). */
const THREAD_MAX = 3000;


const EMOJI = new Set(['🔥', '❤️', '👏', '💪', '😂', '🎉', '👀', '🙏', '💯', '🚀']);
/** Reports from this many people hide a message until a moderator looks. */
const AUTO_HIDE_AT = 3;

@Injectable()
export class CommunityService {
  constructor(
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(Reaction) private readonly reactions: Repository<Reaction>,
    @InjectRepository(Report) private readonly reports: Repository<Report>,
    @InjectRepository(FeedItem) private readonly feed: Repository<FeedItem>,
    @InjectRepository(ChatMute) private readonly mutes: Repository<ChatMute>,
    @InjectRepository(MessageHide) private readonly hides: Repository<MessageHide>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(OrgMember) private readonly members: Repository<OrgMember>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly challengesService: ChallengesService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly events: EventEmitter2,
    private readonly words: WordFilterService,
  ) {}

  // ---------- flagged words (shared with organization messages) ----------

  flaggedWords() {
    return this.words.words();
  }

  setFlaggedWords(adminId: string, words: string[], reason: string) {
    return this.words.setWords(adminId, words, reason);
  }

  private checkWords(userId: string, challengeId: string, body: string) {
    return this.words.check(userId, body, 'a challenge chat', challengeId);
  }

  /** The whole chat of a challenge as it is now, newest kept if it's very long. */
  private async thread(challengeId: string): Promise<ReportThread> {
    const total = await this.messages.countBy({ challengeId });
    const rows = await this.messages.find({ where: { challengeId }, order: { createdAt: 'DESC' }, take: THREAD_MAX });
    rows.reverse();
    const authors = rows.length ? await this.users.findBy({ id: In([...new Set(rows.map((m) => m.authorId))]) }) : [];
    const byId = new Map(authors.map((u) => [u.id, u]));
    return {
      challengeId,
      truncated: total > rows.length,
      messages: rows.map((m) => {
        const u = byId.get(m.authorId);
        return { id: m.id, at: m.createdAt.toISOString(), author: u ? { name: u.name, handle: u.handle } : null, body: m.kind === 'joined' ? '(joined the challenge)' : m.body, image: Boolean(m.image), hidden: Boolean(m.hiddenAt) };
      }),
    };
  }

  /** A report's chat snapshot, for the admin. */
  async reportThread(reportId: string) {
    const r = await this.reports.findOneBy({ id: reportId });
    if (!r) throw notFound('report');
    // Every reporter of the same message got a snapshot; the first one with it is enough.
    const withContext = r.context ? r : await this.reports.findOne({ where: { kind: r.kind, targetId: r.targetId }, order: { createdAt: 'ASC' } });
    if (withContext?.context) return { reportedMessageId: r.kind === 'message' ? r.targetId : null, ...withContext.context };
    if (r.challengeId) return { reportedMessageId: null, ...(await this.thread(r.challengeId)) };
    return null;
  }

  // ---------- admin: read any challenge chat ----------

  /** Challenges with chat messages, most recently active first, with open report counts. */
  /** Challenge chats, most recently active first, a page at a time. */
  async adminChats(opts: { cursor?: string; limit?: unknown } = {}) {
    const limit = pageLimit(opts.limit);
    const c = decodeKey(opts.cursor);
    const params: unknown[] = [limit + 1];
    if (c) params.push(c.value, c.id);
    const all = (await this.messages.query(
      `SELECT m.challenge_id AS "challengeId", count(*)::int AS "messages", max(m.created_at) AS "lastAt", ${stampSql('max(m.created_at)')} AS "lastText",
              (SELECT count(*)::int FROM reports r WHERE r.challenge_id = m.challenge_id AND r.status = 'open') AS "openReports"
         FROM messages m WHERE m.kind = 'text' GROUP BY m.challenge_id
         ${c ? 'HAVING (max(m.created_at), m.challenge_id) < ($2::timestamptz, $3::uuid)' : ''}
         ORDER BY max(m.created_at) DESC, m.challenge_id DESC LIMIT $1`,
      params,
    )) as { challengeId: string; messages: number; lastAt: Date; lastText: string; openReports: number }[];
    const rows = all.slice(0, limit);
    const tail = all.length > limit ? rows[rows.length - 1] : undefined;
    const next = tail ? encodeKey(tail.lastText, tail.challengeId) : null;
    const cs = rows.length ? await this.challenges.findBy({ id: In(rows.map((r) => r.challengeId)) }) : [];
    const byId = new Map(cs.map((c) => [c.id, c]));
    const items = rows.flatMap((r) => {
      const c = byId.get(r.challengeId);
      return c ? [{ challengeId: c.id, slug: c.slug, title: c.title, status: c.status, privacy: c.privacy, participants: c.participantCount, messages: r.messages, lastAt: new Date(r.lastAt).toISOString(), openReports: r.openReports }] : [];
    });
    return { items, next };
  }

  /** One challenge's chat for an admin, 200 messages at a time, older with `before`. */
  async adminChat(challengeId: string, before?: string) {
    const c = await this.challenges.findOneBy({ id: challengeId });
    if (!c) throw notFound('challenge');
    const rows = await this.messages.find({
      where: { challengeId, ...(before ? { createdAt: LessThan(new Date(before)) } : {}) },
      order: { createdAt: 'DESC' },
      take: 200,
    });
    rows.reverse();
    const authors = rows.length ? await this.users.findBy({ id: In([...new Set(rows.map((m) => m.authorId))]) }) : [];
    const byId = new Map(authors.map((u) => [u.id, u]));
    const reported = rows.length ? await this.reports.find({ where: { kind: 'message', targetId: In(rows.map((m) => m.id)) } }) : [];
    const reportCount = new Map<string, number>();
    for (const r of reported) reportCount.set(r.targetId, (reportCount.get(r.targetId) ?? 0) + 1);
    return {
      challenge: { id: c.id, slug: c.slug, title: c.title, status: c.status, privacy: c.privacy },
      messages: rows.map((m) => {
        const u = byId.get(m.authorId);
        return {
          id: m.id,
          at: m.createdAt.toISOString(),
          kind: m.kind,
          author: u ? { ...person(u), id: u.id } : null,
          body: m.body,
          image: Boolean(m.image),
          announcement: m.announcement,
          hidden: m.hiddenAt ? { at: m.hiddenAt.toISOString(), reason: m.hiddenReason } : null,
          reports: reportCount.get(m.id) ?? 0,
        };
      }),
      more: rows.length === 200,
    };
  }

  /** An admin hides (or shows again) a message from any chat. */
  async adminHide(adminId: string, messageId: string, hide: boolean, reason: string) {
    const m = await this.messages.findOneBy({ id: messageId });
    if (!m) throw notFound('message');
    await this.messages.update({ id: m.id }, hide ? { hiddenAt: new Date(), hiddenById: adminId, hiddenReason: reason } : { hiddenAt: null, hiddenById: null, hiddenReason: null });
    await this.audit.log(adminId, hide ? 'Hid chat message' : 'Restored chat message', `Message ${m.id}`, reason, { challengeId: m.challengeId });
    // Hidden messages drop out of open chats at once; a restored one shows on the next load.
    if (hide) this.events.emit('community.live', { room: `challenge:${m.challengeId}`, event: 'message_removed', payload: { id: m.id } });
  }

  /** Chat is for the people in the challenge and its hosts. */
  async access(slug: string, userId: string) {
    const c = await this.challengesService.bySlug(slug);
    if (!c.chatEnabled) throw new AppError('chat_off', 'The host turned off chat for this challenge.', HttpStatus.FORBIDDEN);
    const moderator = await this.isModerator(c, userId);
    const member = await this.participants.existsBy({ challengeId: c.id, userId, status: In(['active', 'completed', 'failed']) });
    if (!member && !moderator) throw forbidden('Join this challenge to read and post in its chat.');
    return { c, moderator };
  }

  async idFor(slug: string) {
    return (await this.challengesService.bySlug(slug)).id;
  }

  async isModerator(c: Challenge, userId: string) {
    if (c.creatorId === userId) return true;
    const u = await this.users.findOneBy({ id: userId });
    if (u?.adminRole) return true;
    if (!c.orgId) return false;
    const m = await this.members.findOneBy({ orgId: c.orgId, userId });
    return Boolean(m && ['Owner', 'Admin', 'Moderator'].includes(m.role));
  }

  async list(slug: string, userId: string, before?: string) {
    const { c } = await this.access(slug, userId);
    // Messages this person deleted for themselves are left out of their view only.
    const hiddenForMe = 'NOT EXISTS (SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = :viewer)';
    const [rows, pinned] = await Promise.all([
      (() => {
        const qb = this.messages.createQueryBuilder('m').where('m.challengeId = :cid', { cid: c.id }).andWhere('m.hiddenAt IS NULL').andWhere(hiddenForMe, { viewer: userId });
        if (before) qb.andWhere('m.createdAt < :before', { before: new Date(before) });
        return qb.orderBy('m.createdAt', 'DESC').take(50).getMany();
      })(),
      before
        ? []
        : this.messages
            .createQueryBuilder('m')
            .where('m.challengeId = :cid', { cid: c.id })
            .andWhere('m.pinned = true')
            .andWhere('m.hiddenAt IS NULL')
            .andWhere(hiddenForMe, { viewer: userId })
            .orderBy('m.createdAt', 'DESC')
            .take(5)
            .getMany(),
    ]);
    const all = [...new Map([...pinned, ...rows].map((m) => [m.id, m])).values()];
    return { items: await this.views(all, userId), hasMore: rows.length === 50 };
  }

  async views(list: Message[], viewerId: string) {
    if (!list.length) return [];
    const [users, reacts] = await Promise.all([
      this.users.findBy({ id: In([...new Set(list.map((m) => m.authorId))]) }),
      this.reactions.findBy({ messageId: In(list.map((m) => m.id)) }),
    ]);
    return list.map((m) => {
      const mine = reacts.filter((r) => r.messageId === m.id);
      const grouped = new Map<string, { emoji: string; count: number; mine?: boolean }>();
      for (const r of mine) {
        const g = grouped.get(r.emoji) ?? { emoji: r.emoji, count: 0 };
        g.count++;
        if (r.userId === viewerId) g.mine = true;
        grouped.set(r.emoji, g);
      }
      return {
        id: m.id,
        person: person(users.find((u) => u.id === m.authorId)!),
        at: m.createdAt.toISOString(),
        body: m.body,
        pinned: m.pinned || undefined,
        announcement: m.announcement || undefined,
        replyTo: m.replyToId ?? undefined,
        // The file itself comes from GET /messages/:id/image; the size lets the app hold its space while it loads.
        image: m.image ? { w: m.image.w, h: m.image.h } : undefined,
        kind: m.kind === 'joined' ? ('joined' as const) : undefined,
        edited: Boolean(m.editedAt) || undefined,
        reactions: [...grouped.values()],
      };
    });
  }

  /** Everyone who can read the chat, for @ mentions: members who joined and the host. */
  async chatMembers(slug: string, userId: string) {
    const { c } = await this.access(slug, userId);
    const ps = await this.participants.find({ where: { challengeId: c.id, status: In(['active', 'completed', 'failed']) }, select: { userId: true }, take: 500 });
    const ids = [...new Set([c.creatorId, ...ps.map((p) => p.userId)].filter(Boolean) as string[])];
    const users = await this.users.findBy({ id: In(ids), status: 'active' });
    // The host first, then everyone else by name.
    return users
      .map((u) => ({ ...person(u), host: u.id === c.creatorId || undefined }))
      .sort((a, b) => Number(Boolean(b.host)) - Number(Boolean(a.host)) || a.name.localeCompare(b.name));
  }

  /** "Tolu joined" in the chat, for everyone in it, live. */
  @OnEvent(Events.ParticipantJoined, { async: true })
  async joinedLine(e: { participantId: string; challengeId: string; userId: string }) {
    const c = await this.challenges.findOneBy({ id: e.challengeId });
    if (!c?.chatEnabled) return;
    const m = await this.messages.save(this.messages.create({ challengeId: c.id, authorId: e.userId, body: '', kind: 'joined', mentions: [] }));
    const [view] = await this.views([m], e.userId);
    this.events.emit('community.live', { room: `challenge:${c.id}`, event: 'message', payload: view });
  }

  /** How someone shows in the chat, for "Tolu is typing". */
  async chatPerson(userId: string) {
    const u = await this.users.findOneBy({ id: userId });
    return u ? person(u) : null;
  }

  /** A chat photo, for people who can read that chat. */
  async imageFile(userId: string, id: string) {
    const m = await this.messages.findOneBy({ id, hiddenAt: IsNull() });
    if (!m?.image) throw notFound('message');
    const c = await this.challenges.findOneByOrFail({ id: m.challengeId });
    await this.access(c.slug, userId);
    return this.storage.get(m.image.key);
  }

  async post(slug: string, userId: string, body: string, replyToId?: string, announcement = false, photo?: Buffer) {
    if (!body.trim() && !photo) throw new AppError('empty_message', 'Write a message or add a photo.');
    const { c, moderator } = await this.access(slug, userId);
    const user = await this.users.findOneByOrFail({ id: userId });
    if (user.status !== 'active') throw forbidden('Your account is under review, so you can’t post right now.');
    const mute = await this.mutes.findOne({ where: [{ userId, challengeId: c.id }, { userId, challengeId: IsNull() }], order: { createdAt: 'DESC' } });
    if (mute && (!mute.until || mute.until > new Date())) {
      throw forbidden(mute.until ? `You can post again after ${mute.until.toUTCString().slice(0, 22)}.` : 'You can’t post in this chat. Contact support if you think this is a mistake.');
    }
    if (announcement && !moderator) throw forbidden('Only hosts and moderators can post announcements.');
    await this.checkWords(userId, c.id, body);
    let replyAuthor: string | undefined;
    if (replyToId) {
      const parent = await this.messages.findOneBy({ id: replyToId, challengeId: c.id });
      if (!parent) throw notFound('message');
      replyAuthor = parent.authorId;
    }
    const handles = [...new Set([...body.matchAll(/@([a-z0-9_]{3,20})/gi)].map((m) => m[1].toLowerCase()))].slice(0, 10);
    const mentioned = handles.length ? await this.users.findBy({ handle: In(handles) }) : [];
    // Only people who can read this chat get mentioned: participants, the host and moderators.
    const mentions: string[] = [];
    for (const u of mentioned) {
      if (u.id === userId) continue;
      const inChat = (await this.participants.existsBy({ challengeId: c.id, userId: u.id })) || (await this.isModerator(c, u.id));
      if (inChat) mentions.push(u.id);
    }
    // Re-encoded and capped at 1600px on the long side, which also strips location and other metadata.
    let image: Message['image'] = null;
    if (photo) {
      const { data, info } = await (await openImage(photo)).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer({ resolveWithObject: true });
      image = { key: await this.storage.put('chat', data, 'image/webp'), w: info.width, h: info.height };
    }
    const m = await this.messages.save(this.messages.create({ challengeId: c.id, authorId: userId, body: body.trim(), replyToId: replyToId ?? null, mentions, announcement, pinned: announcement, image }));
    const [view] = await this.views([m], userId);
    const preview = m.body ? (m.body.length > 120 ? `${m.body.slice(0, 117).trimEnd()}…` : m.body) : 'Photo';
    this.events.emit(Events.MessagePosted, { messageId: m.id, challengeId: c.id, authorId: userId, mentions, replyToAuthorId: replyAuthor, preview } satisfies MessageEvent);
    this.events.emit('community.live', { room: `challenge:${c.id}`, event: 'message', payload: view });
    return view;
  }

  async edit(userId: string, id: string, body: string) {
    const m = await this.messages.findOneBy({ id, authorId: userId, hiddenAt: IsNull() });
    if (!m) throw notFound('message');
    if (Date.now() - m.createdAt.getTime() > 30 * 60_000) throw conflict('edit_window', 'Messages can be edited for 30 minutes after posting.');
    await this.checkWords(userId, m.challengeId, body);
    m.body = body.trim();
    m.editedAt = new Date();
    await this.messages.save(m);
    const [view] = await this.views([m], userId);
    this.events.emit('community.live', { room: `challenge:${m.challengeId}`, event: 'message_updated', payload: view });
    return view;
  }

  /**
   * "me": hides the message from this person's view only (anyone in the chat can do that).
   * "everyone": removes it for all: the author, or a moderator.
   */
  async remove(userId: string, id: string, reason = 'Deleted by author', scope: 'me' | 'everyone' = 'everyone') {
    const m = await this.messages.findOneBy({ id });
    if (!m) throw notFound('message');
    if (scope === 'me') {
      await this.hides.createQueryBuilder().insert().values({ messageId: id, userId }).orIgnore().execute();
      return;
    }
    const c = await this.challenges.findOneByOrFail({ id: m.challengeId });
    const mod = m.authorId !== userId && (await this.isModerator(c, userId));
    if (m.authorId !== userId && !mod) throw forbidden();
    await this.messages.update({ id }, { hiddenAt: new Date(), hiddenById: userId, hiddenReason: reason });
    if (mod) await this.audit.log(userId, 'Removed message', `Message ${id} in ${c.title}`, reason);
    this.events.emit('community.live', { room: `challenge:${m.challengeId}`, event: 'message_removed', payload: { id } });
  }

  async pin(userId: string, id: string, pinned: boolean) {
    const m = await this.messages.findOneBy({ id, hiddenAt: IsNull() });
    if (!m) throw notFound('message');
    const c = await this.challenges.findOneByOrFail({ id: m.challengeId });
    if (!(await this.isModerator(c, userId))) throw forbidden('Only hosts and moderators can pin messages.');
    await this.messages.update({ id }, { pinned });
    this.events.emit('community.live', { room: `challenge:${m.challengeId}`, event: 'message_updated', payload: (await this.views([Object.assign(m, { pinned })], userId))[0] });
  }

  async react(userId: string, id: string, emoji: string) {
    if (!EMOJI.has(emoji)) throw new AppError('invalid_reaction', 'That reaction isn’t available.');
    const m = await this.messages.findOneBy({ id, hiddenAt: IsNull() });
    if (!m) throw notFound('message');
    const c = await this.challenges.findOneByOrFail({ id: m.challengeId });
    await this.access(c.slug, userId);
    // Toggle, so a second tap removes it.
    const existing = await this.reactions.findOneBy({ messageId: id, userId, emoji });
    if (existing) await this.reactions.delete({ id: existing.id });
    else
      // Ignore a conflict: two quick taps can both see "no reaction yet", and the second insert is a no-op.
      await this.reactions.createQueryBuilder().insert().into(Reaction).values({ messageId: id, userId, emoji }).orIgnore().execute();
    const [view] = await this.views([m], userId);
    this.events.emit('community.live', { room: `challenge:${m.challengeId}`, event: 'reaction', payload: { id, reactions: view.reactions.map((r) => ({ emoji: r.emoji, count: r.count })) } });
    return view.reactions;
  }

  async mute(moderatorId: string, slug: string, targetHandle: string, hours: number | null, reason: string) {
    const c = await this.challengesService.bySlug(slug);
    if (!(await this.isModerator(c, moderatorId))) throw forbidden();
    const target = await this.users.findOneBy({ handle: targetHandle.toLowerCase() });
    if (!target) throw notFound('member');
    await this.mutes.save(this.mutes.create({ userId: target.id, challengeId: c.id, until: hours ? new Date(Date.now() + hours * 3600_000) : null, reason, byId: moderatorId }));
    await this.audit.log(moderatorId, 'Restricted chat', `@${target.handle} in ${c.title}`, reason);
  }

  // ---------- reports ----------

  async report(reporterId: string, dto: { kind: 'message' | 'account' | 'challenge'; targetId: string; reason: string; detail?: string }) {
    let subjectUserId: string;
    let challengeId: string | null = null;
    if (dto.kind === 'message') {
      const m = await this.messages.findOneBy({ id: dto.targetId });
      if (!m) throw notFound('message');
      subjectUserId = m.authorId;
      challengeId = m.challengeId;
    } else if (dto.kind === 'account') {
      const u = await this.users.findOneBy({ handle: dto.targetId.toLowerCase() });
      if (!u) throw notFound('member');
      subjectUserId = u.id;
      dto.targetId = u.id;
    } else {
      const c = await this.challenges.findOneBy({ slug: dto.targetId });
      if (!c) throw notFound('challenge');
      subjectUserId = c.creatorId;
      challengeId = c.id;
      dto.targetId = c.id;
    }
    if (subjectUserId === reporterId) throw new AppError('self_report', 'You can’t report yourself.');
    // A reported message goes to admin with the whole chat around it, as it is right now.
    const context = dto.kind === 'message' && challengeId ? await this.thread(challengeId) : null;
    const saved = await this.reports
      .createQueryBuilder()
      .insert()
      .values({ kind: dto.kind, targetId: dto.targetId, subjectUserId, challengeId, reporterId, reason: dto.reason, detail: dto.detail ?? '', context })
      .orIgnore()
      .execute();
    if (dto.kind === 'message') {
      const count = await this.reports.countBy({ kind: 'message', targetId: dto.targetId, status: 'open' });
      if (count >= AUTO_HIDE_AT) await this.messages.update({ id: dto.targetId, hiddenAt: IsNull() }, { hiddenAt: new Date(), hiddenReason: 'Hidden after several reports, pending review' });
    }
    if (saved.identifiers[0]) this.events.emit(Events.Reported, { reportId: saved.identifiers[0].id as string, subjectUserId } satisfies ReportedEvent);
    return { received: true };
  }

  /** Grouped by target for the admin queue. */
  /** Open reports, one row per reported thing (most recently reported first), a page at a time. */
  async openReports(opts: { cursor?: string; limit?: unknown } = {}) {
    const limit = pageLimit(opts.limit);
    const c = decodeKey(opts.cursor);
    const params: unknown[] = [limit + 1];
    if (c) params.push(c.value, c.id);
    const heads = (await this.reports.query(
      `SELECT (array_agg(r.id ORDER BY r.created_at DESC, r.id DESC))[1]::text AS id, ${stampSql('MAX(r.created_at)')} AS last, COUNT(*)::int AS reporters
         FROM reports r WHERE r.status = 'open' GROUP BY r.kind, r.target_id
         ${c ? 'HAVING (MAX(r.created_at), (array_agg(r.id ORDER BY r.created_at DESC, r.id DESC))[1]) < ($2::timestamptz, $3::uuid)' : ''}
         ORDER BY MAX(r.created_at) DESC, 1 DESC LIMIT $1`,
      params,
    )) as { id: string; last: string; reporters: number }[];
    const pageHeads = heads.slice(0, limit);
    const tail = heads.length > limit ? pageHeads[pageHeads.length - 1] : undefined;
    const next = tail ? encodeKey(tail.last, tail.id) : null;
    const rows = pageHeads.length ? await this.reports.findBy({ id: In(pageHeads.map((h) => h.id)) }) : [];
    const groups = new Map<string, Report[]>(pageHeads.flatMap((h) => {
      const r = rows.find((x) => x.id === h.id);
      return r ? [[`${r.kind}:${r.targetId}`, Array.from({ length: h.reporters }, () => r)] as [string, Report[]]] : [];
    }));
    const authors = rows.length ? await this.users.findBy({ id: In([...new Set(rows.map((r) => r.subjectUserId))]) }) : [];
    const cs = rows.length ? await this.challenges.findBy({ id: In(rows.map((r) => r.challengeId).filter((x): x is string => Boolean(x))) }) : [];
    const msgs = rows.length ? await this.messages.findBy({ id: In(rows.filter((r) => r.kind === 'message').map((r) => r.targetId)) }) : [];
    const items = [...groups.values()].map((list) => {
      const r = list[0];
      return {
        id: r.id,
        kind: r.kind,
        targetId: r.targetId,
        author: person(authors.find((u) => u.id === r.subjectUserId)!),
        challenge: cs.find((c) => c.id === r.challengeId)?.title ?? null,
        body: msgs.find((m) => m.id === r.targetId)?.body ?? r.detail,
        reason: r.reason,
        reporters: list.length,
        at: r.createdAt.toISOString(),
      };
    });
    return { items, next };
  }

  async resolveReport(adminId: string, reportId: string, action: 'dismiss' | 'remove' | 'mute', reason: string) {
    const r = await this.reports.findOneBy({ id: reportId });
    if (!r) throw notFound('report');
    if (action === 'remove' && r.kind === 'message') await this.messages.update({ id: r.targetId }, { hiddenAt: new Date(), hiddenById: adminId, hiddenReason: reason });
    if (action === 'dismiss' && r.kind === 'message') await this.messages.update({ id: r.targetId, hiddenReason: 'Hidden after several reports, pending review' }, { hiddenAt: null, hiddenReason: null });
    if (action === 'mute') await this.mutes.save(this.mutes.create({ userId: r.subjectUserId, challengeId: null, until: new Date(Date.now() + 7 * 86_400_000), reason, byId: adminId }));
    await this.reports.update({ kind: r.kind, targetId: r.targetId, status: 'open' }, { status: action === 'dismiss' ? 'dismissed' : 'actioned', resolution: reason });
    await this.audit.log(adminId, action === 'dismiss' ? 'Dismissed report' : action === 'remove' ? 'Removed reported message' : 'Restricted chat', `Report ${reportId}`, reason);
  }

  // ---------- feed ----------

  async feedFor(slug: string, viewerId?: string) {
    const c = await this.challengesService.visible(slug, viewerId);
    const rows = await this.feed.find({ where: { challengeId: c.id, createdAt: MoreThan(new Date(Date.now() - 14 * 86_400_000)) }, order: { createdAt: 'DESC' }, take: 50 });
    return rows.map((f) => ({ id: f.id, at: f.createdAt.toISOString(), text: f.text, kind: f.kind }));
  }

  /** Optional progress updates people choose to share (PRD §12). */
  async share(userId: string, slug: string, text: string) {
    const { c } = await this.access(slug, userId);
    const u = await this.users.findOneByOrFail({ id: userId });
    const item = await this.feed.save(this.feed.create({ challengeId: c.id, userId, kind: 'share', text: `${u.name.split(' ')[0]}: ${text.trim()}` }));
    this.events.emit('community.live', { room: `challenge:${c.id}`, event: 'feed', payload: { id: item.id, at: item.createdAt.toISOString(), text: item.text, kind: item.kind } });
    return { id: item.id };
  }
}
