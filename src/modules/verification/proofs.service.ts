import { HttpStatus, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import exifr from 'exifr';
import { randomInt } from 'node:crypto';
import sharp from 'sharp';
import { In, MoreThan, Not, Repository } from 'typeorm';
import { openImage } from '../../common/images.js';
import { AppError, forbidden, notFound } from '../../common/errors.js';
import { Events, type ProofSubmittedEvent } from '../../common/events.js';
import { AuditService } from '../../core/audit.service.js';
import { mimeOf, StorageService } from '../../core/storage.service.js';
import { Challenge, Participant } from '../challenges/entities/challenge.entities.js';
import { currentPeriod, periodEnd, periodStart, settleAfter, zonedMidnight } from '../challenges/schedule.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { OrgMember } from '../organizations/entities/organization.entities.js';
import { RiskService } from '../risk/risk.service.js';
import { User } from '../users/entities/user.entities.js';
import { videoRecordedAt, videoType } from './video-meta.js';
import { photoMetadataFlags, reviewAgainstRules, summarize, type AutoReview as AutoReviewView, type ImageFacts } from './auto-review.js';
import { ProofSubmission, Verification, type ProofKind } from './entities/verification.entities.js';

const HOUR = 3600_000;
/** Fastest believable pace per exercise, reps per second. */
const MAX_PACE = { pushups: 1.5, situps: 1.6, squats: 1.4 } as const;

/** 64-bit difference hash: robust to resizing and recompression, for duplicate detection. */
async function dhash(img: Buffer) {
  const px = await sharp(img).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
  let bits = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (px[y * 9 + x] > px[y * 9 + x + 1] ? 1n : 0n);
  return bits.toString(16).padStart(16, '0');
}

const hamming = (a: string, b: string) => {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
};

/**
 * Re-counts reps from the joint-angle trace the app records (elbow for push-ups, hip for sit-ups,
 * knee for squats). A rep is a full down-and-up cycle with hysteresis, the same rule the app uses.
 */
export function countReps(angles: number[], exercise: keyof typeof MAX_PACE) {
  // Same thresholds as the app's counter (src/lib/reps.ts in the member app), so honest sets match.
  const [down, up] = exercise === 'situps' ? [70, 120] : exercise === 'squats' ? [100, 160] : [95, 155];
  let reps = 0;
  let low = false;
  for (const a of angles) {
    if (!low && a < down) low = true;
    else if (low && a > up) {
      reps++;
      low = false;
    }
  }
  return reps;
}

/** Hours a host has after a day ends to review its proofs. */
export const REVIEW_HOURS = 24;

/** The spot-check flag: a person looks, but nothing about the proof itself looked wrong. */
const RANDOM_CHECK = 'Random quality check';

/** Days a proof video is kept after it's decided. */
export const VIDEO_KEEP_DAYS = 14;

/** A proof our checks found something wrong with (impossible pace, reused photo…). It only counts once a person approves it. */
export const suspicious = (flags: string[]) => flags.some((f) => f !== RANDOM_CHECK);

@Injectable()
export class ProofsService {
  constructor(
    @InjectRepository(ProofSubmission) private readonly proofs: Repository<ProofSubmission>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(OrgMember) private readonly orgMembers: Repository<OrgMember>,
    @InjectRepository(Verification) private readonly checks: Repository<Verification>,
    private readonly storage: StorageService,
    private readonly risk: RiskService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
    private readonly notifications: NotificationsService,
  ) {}

  /** The active participation and the period proof is for: today, or yesterday within the grace window. */
  private async target(userId: string, slug: string, kind: ProofKind) {
    const c = await this.challenges.findOneBy({ slug });
    if (!c) throw notFound('challenge');
    if (!c.providers.includes(kind)) throw new AppError('wrong_proof', 'This challenge doesn’t use that kind of proof.');
    const p = await this.participants.findOneBy({ challengeId: c.id, userId, status: 'active' });
    if (!p) throw notFound('participation');
    const now = new Date();
    let period = currentPeriod(c, now);
    if (period === null && now >= c.endsAt && now.getTime() < c.endsAt.getTime() + 2 * HOUR) period = c.periodCount - 1;
    if (period === null) throw new AppError('not_running', now < c.startsAt ? 'The challenge hasn’t started yet.' : 'The challenge has ended.');
    return { c, p, period };
  }

  async submitPhoto(userId: string, slug: string, file: Buffer, note: string) {
    const { c, p, period } = await this.target(userId, slug, 'photo');
    const flags: string[] = [];
    const exif = await exifr.parse(file, ['DateTimeOriginal', 'CreateDate', 'ModifyDate', 'OffsetTimeOriginal', 'Software']).catch(() => null);
    const takenAt: Date | null = exif?.DateTimeOriginal ?? exif?.CreateDate ?? null;
    const metadata = photoMetadataFlags(
      { takenAt, modifiedAt: exif?.ModifyDate ?? null, zoned: Boolean(exif?.OffsetTimeOriginal), software: exif?.Software ?? null },
      { start: periodStart(c, period), end: periodEnd(c, period), day: period + 1, now: new Date() },
    );
    flags.push(...metadata);
    // Strip metadata (location!) before storing.
    const clean = await (await openImage(file)).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    const phash = await dhash(clean);
    const recent = await this.proofs.find({ where: { kind: 'photo', createdAt: MoreThan(new Date(Date.now() - 45 * 86_400_000)), phash: Not('') }, select: { id: true, userId: true, phash: true }, take: 5000 });
    for (const r of recent) {
      if (!r.phash || hamming(r.phash, phash) > 6) continue;
      if (r.userId === userId) {
        flags.push('Looks the same as one of your earlier photos');
      } else {
        const other = await this.users.findOneBy({ id: r.userId });
        flags.push(`${Math.round((1 - hamming(r.phash, phash) / 64) * 100)}% match with a photo submitted by @${other?.handle ?? 'another member'}`);
        await this.risk.addSignal(userId, 'duplicate_proof', 'Submitted a photo matching another member’s', 35, `photo:${userId}:${r.id}`, r.userId);
      }
      break;
    }
    const key = await this.storage.put('proofs', clean, 'image/jpeg');
    const saved = await this.proofs.save(
      this.proofs.create({ userId, participantId: p.id, challengeId: c.id, period, kind: 'photo', fileKey: key, note: note.slice(0, 500), phash, takenAt, flags, status: 'pending_review' }),
    );
    if (metadata.length) await this.reportFakePhoto(c, userId, saved.id, period + 1, metadata);
    this.events.emit(Events.ProofSubmitted, { proofId: saved.id, userId, challengeId: c.id } satisfies ProofSubmittedEvent);
    return this.view(saved);
  }

  async submitCamera(userId: string, slug: string, dto: { reps: number; durationSec: number; angles: number[]; startedAt: string }) {
    const { c, p, period } = await this.target(userId, slug, 'camera');
    const exercise = c.verificationConfig.camera?.exercise ?? 'pushups';
    const flags: string[] = [];
    const recount = countReps(dto.angles, exercise);
    if (Math.abs(recount - dto.reps) > Math.max(2, dto.reps * 0.1)) flags.push(`App counted ${dto.reps} reps; the movement trace shows ${recount}`);
    const pace = dto.reps / Math.max(1, dto.durationSec);
    if (pace > MAX_PACE[exercise]) flags.push(`${dto.reps} reps in ${dto.durationSec} seconds, faster than people can do them`);
    if (dto.angles.length < dto.reps * 4) flags.push('Movement trace too short for the number of reps');
    // A small random sample is checked by a person even when nothing looks wrong.
    const audit = !flags.length && randomInt(100) < 5;
    if (audit) flags.push(RANDOM_CHECK);
    const saved = await this.proofs.save(
      this.proofs.create({
        userId,
        participantId: p.id,
        challengeId: c.id,
        period,
        kind: 'camera',
        value: Math.min(dto.reps, recount || dto.reps),
        durationSec: dto.durationSec,
        payload: { exercise, startedAt: dto.startedAt, samples: dto.angles.length, recount },
        flags,
        status: flags.length ? 'pending_review' : 'auto_approved',
      }),
    );
    if (flags.length && !audit) await this.risk.addSignal(userId, 'implausible_activity', flags[0], 10, `camera:${saved.id}`);
    this.events.emit(Events.ProofSubmitted, { proofId: saved.id, userId, challengeId: c.id } satisfies ProofSubmittedEvent);
    return this.view(saved);
  }

  /**
   * Daily totals from Apple Health / Health Connect, sent by the mobile app. Applies to every
   * health challenge the person is in for that date.
   */
  async syncHealth(userId: string, dto: { date: string; steps?: number; distanceM?: number; source: string; samples?: { start: string; end: string; steps: number }[] }) {
    const flags: string[] = [];
    if ((dto.steps ?? 0) > 70_000) flags.push(`${dto.steps} steps in a day is unusually high`);
    if ((dto.distanceM ?? 0) > 100_000) flags.push(`${Math.round((dto.distanceM ?? 0) / 1000)} km in a day is unusually high`);
    for (const s of dto.samples ?? []) {
      const mins = (new Date(s.end).getTime() - new Date(s.start).getTime()) / 60_000;
      if (mins > 0 && s.steps / mins > 260) {
        flags.push('Step rate faster than running pace for a sustained period');
        break;
      }
    }
    const parts = await this.participants.find({ where: { userId, status: 'active' }, relations: { challenge: true } });
    const updated: string[] = [];
    for (const p of parts) {
      const c = p.challenge!;
      if (!c.providers.includes('health')) continue;
      const dayStart = zonedMidnight(dto.date, c.timezone);
      const period = Math.round((dayStart.getTime() - c.startsAt.getTime()) / (c.periodSecs * 1000));
      if (period < 0 || period >= c.periodCount) continue;
      if (Date.now() > periodEnd(c, period).getTime() + 48 * HOUR) continue; // too late to change
      const metric = c.verificationConfig.health?.metric ?? 'steps';
      const value = metric === 'steps' ? (dto.steps ?? 0) : Math.round(dto.distanceM ?? 0);
      const existing = await this.proofs.findOneBy({ participantId: p.id, period, kind: 'health' });
      const row = existing ?? this.proofs.create({ userId, participantId: p.id, challengeId: c.id, period, kind: 'health' });
      Object.assign(row, {
        value: Math.max(existing?.value ?? 0, value),
        payload: { source: dto.source, date: dto.date, steps: dto.steps, distanceM: dto.distanceM },
        flags,
        status: flags.length ? 'pending_review' : 'auto_approved',
      });
      await this.proofs.save(row);
      updated.push(c.slug);
    }
    if (flags.length) await this.risk.addSignal(userId, 'implausible_activity', flags[0], 10, `health:${userId}:${dto.date}`);
    return { applied: updated, flagged: flags.length > 0 };
  }

  async mine(userId: string, slug: string) {
    const c = await this.challenges.findOneBy({ slug });
    if (!c) throw notFound('challenge');
    const rows = await this.proofs.find({ where: { userId, challengeId: c.id }, order: { createdAt: 'DESC' }, take: 100 });
    return rows.map((r) => this.view(r));
  }

  /** Proof images are private: only the person and reviewers can see them. */
  /** A proof's photo or video, or ("clip") the video attached to a camera set. */
  async file(id: string, viewer: { id: string; admin: boolean }, part: 'main' | 'clip' = 'main') {
    const p = await this.proofs.findOneBy({ id });
    const key = part === 'clip' ? (p?.payload.clipKey as string | undefined) : p?.fileKey;
    if (!p || !key) throw notFound('file');
    if (p.userId !== viewer.id && !viewer.admin) {
      const c = await this.challenges.findOneBy({ id: p.challengeId });
      if (!c || !(await this.hosts(c, viewer.id))) throw forbidden();
    }
    return { data: await this.storage.get(key), mime: mimeOf(key) };
  }

  // ---------- video ----------

  /**
   * A short clip as proof for a photo challenge. The host watches it, so it always waits for
   * review; MP4/MOV clips carry a recording date that's checked like a photo's.
   */
  async submitVideo(userId: string, slug: string, file: Buffer, note: string, durationSec: number) {
    const { c, p, period } = await this.target(userId, slug, 'photo');
    const mime = videoType(file);
    if (!mime) throw new AppError('invalid_file', 'Upload an MP4, MOV or WebM video.');
    const recordedAt = videoRecordedAt(file);
    const window = { start: periodStart(c, period), end: periodEnd(c, period), day: period + 1, now: new Date() };
    const metadata = photoMetadataFlags({ takenAt: recordedAt, modifiedAt: null, zoned: true, software: null }, window).map((f) => f.replace(/^Photo taken/, 'Video recorded'));
    const key = await this.storage.put('proofs', file, mime);
    const saved = await this.proofs.save(
      this.proofs.create({
        userId,
        participantId: p.id,
        challengeId: c.id,
        period,
        kind: 'photo',
        fileKey: key,
        note: note.slice(0, 500),
        takenAt: recordedAt,
        durationSec: Math.round(durationSec),
        payload: { media: 'video', bytes: file.length },
        flags: metadata,
        status: 'pending_review',
      }),
    );
    if (metadata.length) await this.reportFakePhoto(c, userId, saved.id, period + 1, metadata);
    this.events.emit(Events.ProofSubmitted, { proofId: saved.id, userId, challengeId: c.id } satisfies ProofSubmittedEvent);
    return this.view(saved);
  }

  /** The recording of a camera set, attached by the app right after the set is sent. */
  async attachClip(userId: string, proofId: string, file: Buffer) {
    const p = await this.proofs.findOneBy({ id: proofId });
    if (!p || p.userId !== userId || p.kind !== 'camera') throw notFound('set');
    if (p.payload.clipKey) throw new AppError('already_attached', 'This set already has a video.', HttpStatus.CONFLICT);
    if (Date.now() - p.createdAt.getTime() > 30 * 60_000) throw new AppError('too_late', 'Attach the video within 30 minutes of the set.');
    const mime = videoType(file);
    if (!mime) throw new AppError('invalid_file', 'Upload an MP4, MOV or WebM video.');
    const clipKey = await this.storage.put('proofs', file, mime);
    const payload = { ...p.payload, clipKey };
    await this.proofs.update({ id: p.id }, { payload: payload as never });
    return this.view({ ...p, payload } as ProofSubmission);
  }

  /** Clips are large: delete them two weeks after a decision. The decision itself is kept. */
  async purgeOldVideos(now = new Date()) {
    const before = new Date(now.getTime() - VIDEO_KEEP_DAYS * 86_400_000);
    const rows = await this.proofs
      .createQueryBuilder('p')
      .where("p.status IN ('approved', 'rejected', 'auto_approved')")
      .andWhere('COALESCE(p.reviewed_at, p.created_at) < :before', { before })
      .andWhere("(p.payload->>'clipKey' IS NOT NULL OR p.payload->>'media' = 'video') AND p.payload->>'videoDeleted' IS NULL")
      .take(100)
      .getMany();
    for (const r of rows) {
      const whole = r.payload.media === 'video';
      const key = whole ? r.fileKey : (r.payload.clipKey as string);
      if (key) await this.storage.remove(key).catch(() => undefined);
      await this.proofs.update({ id: r.id }, { payload: { ...r.payload, videoDeleted: now.toISOString() } as never, ...(whole ? { fileKey: null } : {}) });
    }
    return rows.length;
  }

  // ---------- review (challenge host) ----------

  /** The creator, or for an organization's challenge its owners and admins (same rule as managing it). */
  private async hosts(c: Challenge, userId: string) {
    if (c.creatorId === userId) return true;
    if (!c.orgId) return false;
    const m = await this.orgMembers.findOneBy({ orgId: c.orgId, userId });
    return Boolean(m && ['Owner', 'Admin'].includes(m.role));
  }

  private async hostedChallenge(userId: string, slug: string) {
    const c = await this.challenges.findOneBy({ slug });
    if (!c) throw notFound('challenge');
    if (!(await this.hosts(c, userId))) throw forbidden('Only the challenge host can review submissions.');
    return c;
  }

  /**
   * Everything a challenge's participants have submitted, for its host: uploaded proofs (photos,
   * camera sets) the host can decide, and the automatic daily checks with their evidence.
   */
  async hostSubmissions(userId: string, slug: string) {
    const c = await this.hostedChallenge(userId, slug);
    const [rows, checks] = await Promise.all([
      this.proofs.find({ where: { challengeId: c.id }, order: { createdAt: 'DESC' }, take: 500 }),
      this.checks.find({ where: { challengeId: c.id, provider: Not(In(['photo', 'camera', 'health'])) }, order: { period: 'DESC' }, take: 500 }),
    ]);
    const ids = [...new Set([...rows.map((r) => r.userId), ...checks.map((r) => r.userId)])];
    const users = ids.length ? await this.users.findBy({ id: In(ids) }) : [];
    const who = (id: string) => {
      const u = users.find((x) => x.id === id)!;
      return { name: u.name, handle: u.handle, hue: u.hue, avatarUrl: u.avatarUrl };
    };
    return {
      reviewDeadlineHours: REVIEW_HOURS,
      proofs: rows
        .map((r) => {
          const held = suspicious(r.flags);
          // Clean proofs: when the rule check runs. Flagged ones: when they're rejected if nobody confirms them.
          const reviewBy = (held ? this.finalCutoff(c) : this.reviewDeadline(c, r.period)).toISOString();
          return { ...this.view(r), user: who(r.userId), mine: r.userId === userId, held, reviewBy };
        })
        .sort((a, b) => Number(b.status === 'pending_review') - Number(a.status === 'pending_review')),
      checks: checks.map((v) => ({
        id: v.id,
        day: v.period + 1,
        provider: v.provider,
        state: v.state,
        detail: v.detail,
        evidence: v.evidence,
        decided: v.decidedAt?.toISOString() ?? null,
        user: who(v.userId),
        mine: v.userId === userId,
      })),
    };
  }

  /**
   * Automatic results come from the provider's data, so a host can't overturn them. They can
   * report one they think is gamed; it goes to Stake-Sync's risk team.
   */
  async hostReport(userId: string, checkId: string, reason: string) {
    const v = await this.checks.findOneBy({ id: checkId });
    if (!v) throw notFound('result');
    if (v.userId === userId) throw forbidden('You can’t report your own result.');
    if (v.state !== 'verified') throw new AppError('not_verified', 'Only verified results can be reported.', HttpStatus.CONFLICT);
    const c = await this.challenges.findOneBy({ id: v.challengeId });
    if (!c || !(await this.hosts(c, userId))) throw forbidden('Only the challenge host can report results.');
    await this.risk.addSignal(v.userId, 'reported', `Host of ${c.title} reported day ${v.period + 1}: ${reason}`.slice(0, 500), 15, `host-report:${v.id}`);
    await this.audit.log(userId, 'Reported result', `Verification ${v.id}`, reason);
    return { reported: true };
  }

  /** Hosts have this long after a day ends to review its proofs; after that clean ones are checked against the rules. */
  private reviewDeadline(c: Challenge, period: number) {
    const byWindow = periodEnd(c, period).getTime() + REVIEW_HOURS * 3600_000;
    return new Date(Math.min(byWindow, this.finalCutoff(c).getTime()));
  }

  /**
   * The last moment a proof can stay undecided. It leaves part of the dispute window (3–24 hours)
   * so someone whose flagged proof is rejected here can still dispute before settlement.
   */
  private finalCutoff(c: Challenge) {
    const room = Math.max(3 * 3600_000, Math.min(24 * 3600_000, (c.disputeWindowSecs * 1000) / 2));
    return new Date(settleAfter(c).getTime() - room);
  }

  /**
   * Run by the verification sweep. Clean proofs nobody reviewed in time are checked against the
   * challenge's rules (see auto-review.ts) and approved only if they pass.
   * Flagged ones never do: after the host's window they wait for a Stake-Sync moderator (the admin
   * queue shows them), and if still undecided at the final cutoff they're rejected, which the
   * person can dispute.
   */
  async approveOverdue(now = new Date()) {
    const waiting = await this.proofs.find({ where: { status: 'pending_review' }, take: 1000 });
    if (!waiting.length) return 0;
    const cs = await this.challenges.findBy({ id: In([...new Set(waiting.map((p) => p.challengeId))]) });
    let n = 0;
    for (const p of waiting) {
      const c = cs.find((x) => x.id === p.challengeId);
      if (!c) continue;
      let approve: boolean;
      let reason: string;
      let payload = p.payload;
      if (!suspicious(p.flags)) {
        if (this.reviewDeadline(c, p.period) > now) continue;
        // The host didn't look: check it against the challenge's rules instead of waving it through.
        const review = reviewAgainstRules(p, c, p.kind === 'photo' && p.fileKey && p.payload.media !== 'video' ? await this.imageFacts(p.fileKey) : null);
        approve = review.passed;
        reason = summarize(review);
        payload = { ...p.payload, autoReview: review };
      } else {
        if (this.finalCutoff(c) > now) continue;
        approve = false;
        reason = `Our checks flagged it (${p.flags.find((f) => f !== RANDOM_CHECK)}) and no reviewer confirmed it in time. Dispute the day if it was real.`;
      }
      const res = await this.proofs.update({ id: p.id, status: 'pending_review' }, { status: approve ? 'approved' : 'rejected', reviewedAt: now, reviewReason: reason, payload: payload as never });
      if (res.affected) {
        n++;
        this.events.emit('verification.proof_reviewed', { proofId: p.id, userId: p.userId, challengeId: p.challengeId, day: p.period + 1, approved: approve, reason: approve ? 'auto' : reason });
      }
    }
    return n;
  }

  /**
   * The photo's own metadata doesn't fit the day: tell Stake-Sync's risk team and the challenge's
   * hosts, who decide it (it's held, never auto-approved).
   */
  private async reportFakePhoto(c: Challenge, userId: string, proofId: string, day: number, metadata: string[]) {
    await this.risk.addSignal(userId, 'implausible_activity', `Possible fake proof in ${c.title}, day ${day}: ${metadata.join('; ')}`.slice(0, 500), 20, `photo-meta:${proofId}`);
    const hosts = [c.creatorId];
    if (c.orgId) hosts.push(...(await this.orgMembers.findBy({ orgId: c.orgId, role: In(['Owner', 'Admin']) })).map((m) => m.userId));
    const who = await this.users.findOneBy({ id: userId });
    await this.notifications.notifyMany(
      [...new Set(hosts)].filter((id) => id !== userId),
      {
        kind: 'problem',
        title: `Check a photo in ${c.title}`,
        body: `${who?.name ?? 'A participant'}’s photo for day ${day} may not be from that day: ${metadata[0]}. It won’t count until you approve it.`,
        href: `/c/${c.slug}?tab=submissions`,
        dedupeKey: `photo-meta:${proofId}`,
      },
    );
  }

  /** Size and detail of a stored photo, for the rule check. Null if it can't be read. */
  private async imageFacts(key: string): Promise<ImageFacts | null> {
    try {
      const img = sharp(await this.storage.get(key));
      const [meta, stats] = await Promise.all([img.metadata(), img.stats()]);
      const colour = stats.channels.slice(0, 3);
      return { width: meta.width ?? 0, height: meta.height ?? 0, stdev: colour.reduce((n, ch) => n + ch.stdev, 0) / Math.max(1, colour.length) };
    } catch {
      return null;
    }
  }

  /** A host's decision. Nobody reviews their own proof, and a rejection can still be disputed. */
  async hostReview(userId: string, id: string, approve: boolean, reason: string) {
    const p = await this.proofs.findOneBy({ id });
    if (!p) throw notFound('proof');
    if (p.userId === userId) throw forbidden('You can’t review your own submission.');
    const c = await this.challenges.findOneBy({ id: p.challengeId });
    if (!c || !(await this.hosts(c, userId))) throw forbidden('Only the challenge host can review submissions.');
    return this.review(userId, id, approve, reason);
  }

  // ---------- review (admin) ----------

  async queue() {
    const rows = await this.proofs.find({ where: { status: 'pending_review' }, order: { createdAt: 'ASC' }, take: 200 });
    const users = rows.length ? await this.users.findBy({ id: In([...new Set(rows.map((r) => r.userId))]) }) : [];
    const challenges = rows.length ? await this.challenges.findBy({ id: In([...new Set(rows.map((r) => r.challengeId))]) }) : [];
    const now = Date.now();
    return rows
      .map((r) => {
        const u = users.find((x) => x.id === r.userId)!;
        const c = challenges.find((x) => x.id === r.challengeId);
        // Flagged proofs the host didn't decide in time are Stake-Sync's to decide now.
        const escalated = Boolean(c && suspicious(r.flags) && this.reviewDeadline(c, r.period).getTime() <= now);
        return {
          ...this.view(r),
          user: { name: u.name, handle: u.handle, hue: u.hue, avatarUrl: u.avatarUrl },
          challenge: c?.title ?? '',
          escalated,
          rejectAt: c && suspicious(r.flags) ? this.finalCutoff(c).toISOString() : null,
        };
      })
      .sort((a, b) => Number(b.escalated) - Number(a.escalated));
  }

  async review(adminId: string, id: string, approve: boolean, reason: string) {
    const p = await this.proofs.findOneBy({ id });
    if (!p) throw notFound('proof');
    if (p.status !== 'pending_review') throw new AppError('already_reviewed', 'Someone already reviewed this.', HttpStatus.CONFLICT);
    await this.proofs.update({ id }, { status: approve ? 'approved' : 'rejected', reviewedById: adminId, reviewedAt: new Date(), reviewReason: reason });
    await this.audit.log(adminId, approve ? 'Approved proof' : 'Rejected proof', `Proof ${id}`, reason);
    this.events.emit('verification.proof_reviewed', { proofId: id, userId: p.userId, challengeId: p.challengeId, day: p.period + 1, approved: approve, reason });
    return { status: approve ? 'approved' : 'rejected' };
  }

  view(r: ProofSubmission) {
    return {
      id: r.id,
      kind: r.kind,
      day: r.period + 1,
      submitted: r.createdAt.toISOString(),
      note: r.note || undefined,
      value: r.value,
      reps: r.kind === 'camera' ? r.value : undefined,
      flags: r.flags,
      status: r.status,
      reviewReason: r.reviewReason,
      hasFile: Boolean(r.fileKey),
      media: r.payload?.media === 'video' ? ('video' as const) : r.kind === 'photo' ? ('photo' as const) : null,
      hasClip: Boolean(r.payload?.clipKey),
      autoReview: (r.payload?.autoReview as AutoReviewView | undefined) ?? null,
    };
  }
}
