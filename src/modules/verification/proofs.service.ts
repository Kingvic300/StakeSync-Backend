import { CryptoService } from '../../core/crypto.service.js';
import { isDuel } from '../../common/settlement-math.js';
import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import exifr from 'exifr';
import { randomInt } from 'node:crypto';
import sharp, { type Metadata as SharpMetadata } from 'sharp';
import { In, Not, Repository } from 'typeorm';
import { openImage } from '../../common/images.js';
import { AppError, forbidden, notFound } from '../../common/errors.js';
import { Events, type ProofSubmittedEvent } from '../../common/events.js';
import { AuditService } from '../../core/audit.service.js';
import { mimeOf, StorageService } from '../../core/storage.service.js';
import { Challenge, Participant, type ProviderKey } from '../challenges/entities/challenge.entities.js';
import { currentPeriod, periodEnd, periodStart, settleAfter, zonedMidnight } from '../challenges/schedule.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { OrgMember } from '../organizations/entities/organization.entities.js';
import { RiskService } from '../risk/risk.service.js';
import { ConnectedAccount, User } from '../users/entities/user.entities.js';
import { PROVIDER_LABELS } from '../../common/providers.js';
import { sha256Hex } from '../../common/crypto.js';
import { decodeCursor, encodeCursor, pageLimit } from '../../common/cursor.js';
import { fetchPost, hasTag, saysDay } from './clients/posts.js';
import { videoRecordedAt, videoType } from './video-meta.js';
import { photoMetadataFlags, reviewAgainstRules, summarize, type AutoReview as AutoReviewView, type ImageFacts } from './auto-review.js';
import { ProofSubmission, Verification } from './entities/verification.entities.js';
import { plural } from '../../common/plural.js';

const HOUR = 3600_000;

/** EXIF tags kept for reviewers. GPS tags are read only to say whether the photo had a location; coordinates are never stored. */
const EXIF_TAGS = [
  'DateTimeOriginal', 'CreateDate', 'ModifyDate', 'OffsetTimeOriginal', 'Software',
  'Make', 'Model', 'LensModel', 'ExposureTime', 'FNumber', 'ISO', 'FocalLength', 'Flash', 'ExifImageWidth', 'ExifImageHeight',
  'GPSLatitude', 'GPSLongitude',
];

export interface PhotoMeta {
  hasExif: boolean;
  takenAt: string | null;
  modifiedAt: string | null;
  offset: string | null;
  software: string | null;
  make: string | null;
  model: string | null;
  lens: string | null;
  exposure: string | null;
  aperture: number | null;
  iso: number | null;
  focalLength: number | null;
  flash: string | null;
  hadLocation: boolean;
  format: string | null;
  width: number | null;
  height: number | null;
  bytes: number;
  sha256: string;
}

const iso = (d: unknown) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null);
const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Facts about the original upload, safe to keep: no coordinates, no maker notes. */
function photoMeta(exif: Record<string, unknown> | null | undefined, original: SharpMetadata, file: Buffer): PhotoMeta {
  const e = exif ?? {};
  const exposure = num(e.ExposureTime);
  return {
    hasExif: Boolean(exif && Object.keys(exif).length),
    takenAt: iso(e.DateTimeOriginal ?? e.CreateDate),
    modifiedAt: iso(e.ModifyDate),
    offset: text(e.OffsetTimeOriginal),
    software: text(e.Software),
    make: text(e.Make),
    model: text(e.Model),
    lens: text(e.LensModel),
    exposure: exposure ? (exposure >= 1 ? `${exposure}s` : `1/${Math.round(1 / exposure)}s`) : null,
    aperture: num(e.FNumber),
    iso: num(e.ISO),
    focalLength: num(e.FocalLength),
    flash: text(e.Flash),
    hadLocation: e.GPSLatitude !== undefined || e.GPSLongitude !== undefined || e.latitude !== undefined,
    format: original.format ?? null,
    width: original.autoOrient?.width ?? original.width ?? null,
    height: original.autoOrient?.height ?? original.height ?? null,
    bytes: file.length,
    sha256: sha256Hex(file),
  };
}
/** Fastest believable pace per exercise, reps per second. */
const MAX_PACE = { pushups: 1.5, situps: 1.6, squats: 1.4 } as const;

/** 64-bit difference hash: robust to resizing and recompression, for duplicate detection. */
async function dhash(img: Buffer) {
  const px = await sharp(img).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
  let bits = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (px[y * 9 + x] > px[y * 9 + x + 1] ? 1n : 0n);
  return bits.toString(16).padStart(16, '0');
}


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
const MUTUAL_ONLY = 'Only confirmed by members they confirm back';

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
    // Last, so tests that build the service by position keep working.
    @InjectRepository(ConnectedAccount) private readonly connections: Repository<ConnectedAccount>,
    @Optional() private readonly crypto?: CryptoService,
  ) {}

  /**
   * With fair-play checks on, each photo day has a 4-digit code that must appear in the photo
   * (written on paper, or on another screen). It can't be known ahead of time, so old photos and
   * photos taken for someone else don't pass.
   */
  photoCode(c: Challenge, period: number) {
    if (!c.verificationConfig.strict || !this.crypto) return null;
    return String(parseInt(this.crypto.hmac(`photo-code:${c.id}:${period}`).slice(0, 8), 16) % 10_000).padStart(4, '0');
  }

  /** Today's photo code, for the person about to take their photo. */
  async todayCode(userId: string, slug: string) {
    const { c, period } = await this.target(userId, slug, 'photo');
    return { day: period + 1, code: this.photoCode(c, period) };
  }

  /** The active participation and the period proof is for: today, or yesterday within the grace window. */
  private async target(userId: string, slug: string, kind: ProviderKey) {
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
    const exif = await exifr.parse(file, EXIF_TAGS).catch(() => null);
    const takenAt: Date | null = exif?.DateTimeOriginal ?? exif?.CreateDate ?? null;
    const metadata = photoMetadataFlags(
      { takenAt, modifiedAt: exif?.ModifyDate ?? null, zoned: Boolean(exif?.OffsetTimeOriginal), software: exif?.Software ?? null },
      { start: periodStart(c, period), end: periodEnd(c, period), day: period + 1, now: new Date() },
    );
    flags.push(...metadata);
    // Strip metadata (location!) before storing. Reviewers get the camera facts below instead, never the coordinates.
    const image = await openImage(file);
    const original = await image.metadata();
    const clean = await image.rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    const phash = await dhash(clean);
    // Same-user matches win over other members' so the flag points at the most likely reuse.
    const match = await this.closestPhoto(phash, new Date(Date.now() - 45 * 86_400_000), { preferUser: userId });
    if (match && match.userId === userId) {
      flags.push('Looks the same as one of your earlier photos');
    } else if (match) {
      const other = await this.users.findOne({ where: { id: match.userId }, select: { id: true, handle: true } });
      flags.push(`${Math.round((1 - match.distance / 64) * 100)}% match with a photo submitted by @${other?.handle ?? 'another member'}`);
      await this.risk.addSignal(userId, 'duplicate_proof', 'Submitted a photo matching another member’s', 35, `photo:${userId}:${match.id}`, match.userId);
    }
    const meta = photoMeta(exif, original, file);
    const key = await this.storage.put('proofs', clean, 'image/jpeg');
    const saved = await this.proofs.save(
      this.proofs.create({ userId, participantId: p.id, challengeId: c.id, period, kind: 'photo', fileKey: key, note: note.slice(0, 500), phash, takenAt, flags, status: 'pending_review', payload: { ...(this.photoCode(c, period) ? { code: this.photoCode(c, period) } : {}), meta } }),
    );
    if (metadata.length) await this.reportFakePhoto(c, userId, saved.id, period + 1, metadata);
    this.events.emit(Events.ProofSubmitted, { proofId: saved.id, userId, challengeId: c.id } satisfies ProofSubmittedEvent);
    return this.view(saved);
  }

  /**
   * A public post, checked from its link the moment it's sent: right platform, the person's own
   * connected account, posted during a challenge day, the host's tag and day number, and never
   * used before by anyone. Nothing is saved when a check fails; the person sees why and can fix it.
   */
  async submitPost(userId: string, slug: string, url: string) {
    const { c, p, period: current } = await this.target(userId, slug, 'post');
    const cfg = c.verificationConfig.post ?? { platforms: ['x', 'linkedin', 'bluesky', 'tiktok'] };
    const post = await fetchPost(url);
    const site = PROVIDER_LABELS[post.platform];
    if (!cfg.platforms.includes(post.platform)) {
      throw new AppError('wrong_platform', `This challenge counts posts on ${cfg.platforms.map((x) => PROVIDER_LABELS[x]).join(' or ')}, not ${site}.`);
    }
    const conn = await this.connections.findOneBy({ userId, provider: post.platform, status: 'active' });
    if (!conn) throw new AppError('connect_first', `Connect your ${site} account first, so we know this post is yours.`);
    if (conn.externalId !== post.authorId) throw new AppError('wrong_account', `That post is from ${post.author}, but your connected ${site} account is ${conn.username}.`);
    // The day the post went up, in the challenge's own days. Yesterday's post still counts during the grace window.
    const period = currentPeriod(c, post.postedAt);
    const now = new Date();
    if (period === null || period > current || now.getTime() > periodEnd(c, period).getTime() + 2 * HOUR) {
      throw new AppError('wrong_day', `That post went up ${post.postedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC, which isn’t today in this challenge. Share the post you made today.`);
    }
    if (cfg.tag && !hasTag(post.text, cfg.tag)) throw new AppError('missing_tag', `The post needs to include ${cfg.tag}. Edit it or post again with the tag.`);
    if (cfg.dayNumber && !saysDay(post.text, period + 1)) throw new AppError('missing_day', `The post needs to say which day it is, like “Day ${period + 1}”.`);
    // One post counts once, for one person. The hash of the post ID goes in the indexed duplicate column.
    const phash = sha256Hex(`post:${post.platform}:${post.id}`).slice(0, 16);
    const used = await this.proofs.findOneBy({ kind: 'post', phash });
    if (used) {
      if (used.userId !== userId) await this.risk.addSignal(userId, 'duplicate_proof', 'Shared a post another member already used', 35, `post:${userId}:${used.id}`, used.userId);
      throw new AppError('post_used', used.userId === userId ? 'You’ve already shared this post. Make a new one for today.' : 'That post has already been used. Share a post of your own.');
    }
    const saved = await this.proofs.save(
      this.proofs.create({
        userId,
        participantId: p.id,
        challengeId: c.id,
        period,
        kind: 'post',
        note: post.text.slice(0, 500),
        phash,
        takenAt: post.postedAt,
        payload: { platform: post.platform, url: post.url, postId: post.id, author: post.author },
        flags: [],
        status: 'auto_approved',
      }),
    );
    return this.view(saved);
  }

  // ---------- friend check ----------

  /**
   * Friend-checked days: the person says what they did, and other members (or the host) confirm
   * or deny it. It counts once enough confirm; nobody answering in time falls back to the usual
   * review deadline, like an unreviewed photo.
   */
  async submitClaim(userId: string, slug: string, note: string) {
    const { c, p, period } = await this.target(userId, slug, 'friends');
    const text = note.trim();
    if (text.length < 10) throw new AppError('claim_too_short', 'Say what you did today in a sentence or two, so others can confirm it.');
    const existing = await this.proofs.findOneBy({ participantId: p.id, period, kind: 'claim' });
    if (existing && existing.status !== 'rejected') throw new AppError('claim_exists', 'You’ve already posted today. Others can confirm it now.');
    const saved = await this.proofs.save(
      this.proofs.create({ userId, participantId: p.id, challengeId: c.id, period, kind: 'claim', note: text.slice(0, 500), takenAt: new Date(), flags: [], payload: { votes: {} }, status: 'pending_review' }),
    );
    this.events.emit(Events.ProofSubmitted, { proofId: saved.id, userId, challengeId: c.id } satisfies ProofSubmittedEvent);
    return this.view(saved);
  }

  /** Other members' recent days, with how each one stands and how this person voted. */
  async claimsToConfirm(userId: string, slug: string) {
    const c = await this.challenges.findOneBy({ slug });
    if (!c) throw notFound('challenge');
    const me = await this.participants.findOneBy({ challengeId: c.id, userId, status: 'active' });
    if (!me && !(await this.hosts(c, userId))) throw forbidden('Only members and the host can confirm days.');
    const current = currentPeriod(c, new Date()) ?? c.periodCount - 1;
    const rows = await this.proofs.find({ where: { challengeId: c.id, kind: 'claim', period: In([current - 1, current]) }, order: { createdAt: 'DESC' }, take: 200 });
    const people = await this.users.findBy({ id: In([...new Set(rows.map((r) => r.userId))]) });
    const need = c.verificationConfig.friends?.minConfirms ?? 1;
    return rows.map((r) => {
      const votes = (r.payload.votes ?? {}) as Record<string, { confirm: boolean }>;
      const u = people.find((x) => x.id === r.userId);
      return {
        id: r.id,
        day: r.period + 1,
        note: r.note,
        status: r.status,
        person: { name: u?.name ?? 'Member', handle: u?.handle ?? '' },
        mine: r.userId === userId,
        confirms: Object.values(votes).filter((v) => v.confirm).length,
        denies: Object.values(votes).filter((v) => !v.confirm).length,
        needed: need,
        myVote: votes[userId] ? (votes[userId].confirm ? 'confirm' : 'deny') : null,
        submitted: r.createdAt.toISOString(),
      };
    });
  }

  async voteClaim(userId: string, proofId: string, confirm: boolean, reason = '') {
    const r = await this.proofs.findOneBy({ id: proofId, kind: 'claim' });
    if (!r) throw notFound('day');
    if (r.userId === userId) throw forbidden('You can’t confirm your own day.');
    if (r.status !== 'pending_review') throw new AppError('already_decided', 'This day has already been decided.', HttpStatus.CONFLICT);
    const c = await this.challenges.findOneBy({ id: r.challengeId });
    if (!c) throw notFound('challenge');
    const member = await this.participants.existsBy({ challengeId: c.id, userId, status: 'active' });
    if (!member && !(await this.hosts(c, userId))) throw forbidden('Only members and the host can confirm days.');
    if (!confirm && reason.trim().length < 3) throw new AppError('reason_needed', 'Say briefly why you don’t think it happened. They’ll see it.');
    const votes = { ...((r.payload.votes ?? {}) as Record<string, { confirm: boolean; at: string; reason?: string }>), [userId]: { confirm, at: new Date().toISOString(), ...(reason.trim() ? { reason: reason.trim().slice(0, 300) } : {}) } };
    const need = c.verificationConfig.friends?.minConfirms ?? 1;
    // Fair play: two people who keep confirming each other's days count for less. Once someone has
    // confirmed three of yours, their confirmations of you need someone else (or the host) as well.
    const mutual = c.verificationConfig.strict ? await this.mutualVoters(c.id, r.userId, Object.keys(votes)) : new Set<string>();
    const yes = Object.entries(votes).filter(([who, v]) => v.confirm && !mutual.has(who)).length;
    const mutualYes = Object.entries(votes).filter(([who, v]) => v.confirm && mutual.has(who)).length;
    const no = Object.values(votes).length - yes;
    // The host's word settles it; otherwise it takes enough members, and more of them than the other side.
    const host = await this.hosts(c, userId);
    const status = host ? (confirm ? 'approved' : 'rejected') : yes >= need && yes > no ? 'approved' : no >= need && no > yes + mutualYes ? 'rejected' : 'pending_review';
    // Only vouched for by people they vouch for back: flagged, so it isn't approved just by waiting.
    if (status === 'pending_review' && mutualYes && !yes && !r.flags.includes(MUTUAL_ONLY)) await this.proofs.update({ id: r.id }, { flags: [...r.flags, MUTUAL_ONLY] });
    const decided = status !== 'pending_review';
    await this.proofs.update(
      { id: r.id, status: 'pending_review' },
      {
        payload: { ...r.payload, votes },
        status,
        ...(decided
          ? { reviewedById: userId, reviewedAt: new Date(), reviewReason: status === 'approved' ? `Confirmed by ${host ? 'the host' : `${yes} member${yes === 1 ? '' : 's'}`}` : `Not confirmed: ${reason.trim() || 'other members said it didn’t happen'}` }
          : {}),
      },
    );
    return { status, confirms: yes, denies: no, needed: need };
  }

  /** Of these voters, the ones whose own days the claimant has confirmed at least three times in this challenge. */
  private async mutualVoters(challengeId: string, claimant: string, voters: string[]) {
    if (!voters.length) return new Set<string>();
    const theirs = await this.proofs.find({ where: { challengeId, kind: 'claim', userId: In(voters) }, select: { userId: true, payload: true }, take: 2000 });
    const count = new Map<string, number>();
    for (const t of theirs) if ((t.payload.votes as Record<string, { confirm: boolean }> | undefined)?.[claimant]?.confirm) count.set(t.userId, (count.get(t.userId) ?? 0) + 1);
    return new Set([...count].filter(([, n]) => n >= 3).map(([id]) => id));
  }

  // ---------- location check-in ----------

  /** Where this person checks in, for challenges where everyone uses their own place (a gym, a library). */
  async setCheckinPlace(userId: string, slug: string, place: { name: string; lat: number; lng: number }) {
    const c = await this.challenges.findOneBy({ slug });
    if (!c) throw notFound('challenge');
    if (!c.providers.includes('checkin')) throw new AppError('wrong_proof', 'This challenge doesn’t use check-ins.');
    if (c.verificationConfig.checkin?.place) throw new AppError('host_place', `Everyone checks in at ${c.verificationConfig.checkin.place.name}.`);
    const p = await this.participants.findOneBy({ challengeId: c.id, userId, status: 'active' });
    if (!p) throw notFound('participation');
    if (await this.proofs.existsBy({ participantId: p.id, kind: 'checkin' })) throw new AppError('place_locked', 'Your place is locked once you’ve checked in, so it can’t be moved closer to home.');
    const saved = { name: place.name.trim().slice(0, 80), lat: Math.round(place.lat * 1e6) / 1e6, lng: Math.round(place.lng * 1e6) / 1e6 };
    await this.participants.update({ id: p.id }, { baseline: { ...p.baseline, place: saved } });
    return { place: saved };
  }

  async submitCheckin(userId: string, slug: string, at: { lat: number; lng: number; accuracy: number }) {
    const { c, p, period } = await this.target(userId, slug, 'checkin');
    const cfg = c.verificationConfig.checkin ?? { radiusM: 150 };
    const place = cfg.place ?? (p.baseline.place as { name: string; lat: number; lng: number } | undefined);
    if (!place) throw new AppError('no_place', 'Save the place you’ll check in at first.');
    if (at.accuracy > 200) throw new AppError('rough_location', 'Your location is too rough right now. Step outside or near a window, wait a few seconds, and try again.');
    const distance = Math.round(metresBetween(place, at));
    if (distance > cfg.radiusM + Math.min(at.accuracy, 100)) {
      throw new AppError('too_far', `You’re about ${distance >= 1000 ? `${(distance / 1000).toFixed(1)} km` : `${distance} m`} from ${place.name}. Check in when you’re there.`);
    }
    const flags: string[] = [];
    // Real GPS readings always wobble a little; perfect accuracy or a repeat of the exact same point suggests a faked location.
    if (at.accuracy < 1) flags.push('Location accuracy looks simulated');
    const earlier = await this.proofs.find({ where: { participantId: p.id, kind: 'checkin' }, select: { id: true, payload: true, period: true }, take: 500 });
    if (earlier.some((e) => e.period !== period && e.payload.lat === at.lat && e.payload.lng === at.lng)) flags.push('Exactly the same location as an earlier day');
    // Fair play: the exact same point as another member's check-in means a shared, faked location.
    if (c.verificationConfig.strict) {
      const others = await this.proofs.find({ where: { challengeId: c.id, kind: 'checkin', userId: Not(userId) }, select: { id: true, payload: true }, take: 2000 });
      if (others.some((e) => e.payload.lat === at.lat && e.payload.lng === at.lng)) flags.push('Exactly the same location as another member’s check-in');
    }
    const saved = await this.proofs.save(
      this.proofs.create({
        userId,
        participantId: p.id,
        challengeId: c.id,
        period,
        kind: 'checkin',
        takenAt: new Date(),
        flags,
        payload: { lat: at.lat, lng: at.lng, accuracy: Math.round(at.accuracy), distanceM: distance, place: place.name },
        status: flags.length ? 'pending_review' : 'auto_approved',
      }),
    );
    if (flags.length) this.events.emit(Events.ProofSubmitted, { proofId: saved.id, userId, challengeId: c.id } satisfies ProofSubmittedEvent);
    const today = earlier.filter((e) => e.period === period).length + 1;
    const next = cfg.minMinutes && today === 1 ? new Date(Date.now() + cfg.minMinutes * 60_000).toISOString() : null;
    return { ...this.view(saved), place: place.name, distanceM: distance, checkOutAfter: next };
  }

  async submitCamera(userId: string, slug: string, dto: { reps: number; durationSec: number; angles: number[]; startedAt: string }) {
    const { c, p, period } = await this.target(userId, slug, 'camera');
    const exercise = c.verificationConfig.camera?.exercise ?? 'pushups';
    const flags: string[] = [];
    const recount = countReps(dto.angles, exercise);
    if (Math.abs(recount - dto.reps) > Math.max(2, dto.reps * 0.1)) flags.push(`App counted ${plural(dto.reps, 'rep')}; the movement trace shows ${recount}`);
    const pace = dto.reps / Math.max(1, dto.durationSec);
    if (pace > MAX_PACE[exercise]) flags.push(`${plural(dto.reps, 'rep')} in ${plural(dto.durationSec, 'second')}, faster than people can do them`);
    if (dto.angles.length < dto.reps * 4) flags.push('Movement trace too short for the number of reps');
    // A small random sample is checked by a person even when nothing looks wrong.
    // With fair-play checks on, one set in four is looked at (the app attaches the clip).
    const audit = !flags.length && randomInt(100) < (c.verificationConfig.strict ? 25 : 5);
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
  async hosts(c: Challenge, userId: string) {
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
        // An automatic result held for the host to look at (a big paste, code matching another member).
        review: v.state === 'pending' && typeof v.evidence?.review === 'string' ? { reason: v.evidence.review as string, by: v.nextAttemptAt?.toISOString() ?? null } : null,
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
  reviewDeadline(c: Challenge, period: number) {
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
        // A photo with a daily code needs a person to read the code: when the host doesn't look in
        // time, it waits in Stake-Sync's review queue until the final cutoff before the rule check.
        const needsPerson = Boolean(p.payload?.code) || (isDuel(c) && p.kind !== 'camera');
        if ((needsPerson ? this.finalCutoff(c) : this.reviewDeadline(c, p.period)) > now) continue;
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
    // In a 1-on-1 the host is the other side, so they can't judge their opponent's proof. It goes to Stake-Sync's review queue instead.
    if (isDuel(c) && (await this.participants.existsBy({ challengeId: c.id, userId }))) {
      throw forbidden('You’re competing in this 1-on-1, so Stake-Sync reviews the other person’s proof instead of you.');
    }
    return this.review(userId, id, approve, reason);
  }

  // ---------- review (admin) ----------

  async queue() {
    const rows = await this.proofs.find({ where: { status: 'pending_review' }, order: { createdAt: 'ASC' }, take: 200 });
    if (!rows.length) return [];
    const [users, challenges] = await Promise.all([
      this.users.find({ where: { id: In([...new Set(rows.map((r) => r.userId))]) }, select: { id: true, name: true, handle: true, hue: true, avatarUrl: true } }),
      this.challenges.findBy({ id: In([...new Set(rows.map((r) => r.challengeId))]) }),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const challengeById = new Map(challenges.map((c) => [c.id, c]));
    const now = Date.now();
    return rows
      .map((r) => {
        const u = userById.get(r.userId)!;
        const c = challengeById.get(r.challengeId);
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

  /**
   * The closest earlier photo by perceptual hash, worked out in Postgres (Hamming distance on the
   * 64-bit hash) so we never pull thousands of rows into Node. Null when nothing is within `max` bits.
   */
  private async closestPhoto(phash: string, since: Date, opts: { excludeId?: string; preferUser?: string; max?: number } = {}) {
    const distance = "length(replace((('x' || p.phash)::bit(64) # ('x' || CAST(:hash AS text))::bit(64))::text, '0', ''))";
    const q = this.proofs
      .createQueryBuilder('p')
      .select('p.id', 'id')
      .addSelect('p.user_id', 'userId')
      .addSelect('p.created_at', 'createdAt')
      .addSelect(distance, 'distance')
      .where("p.kind = 'photo'")
      .andWhere('p.created_at > :since', { since })
      .andWhere('length(p.phash) = 16')
      .andWhere(`${distance} <= :max`, { hash: phash, max: opts.max ?? 6 });
    if (opts.excludeId) q.andWhere('p.id <> :excludeId', { excludeId: opts.excludeId });
    if (opts.preferUser) q.orderBy('(p.user_id = :preferUser)', 'DESC').setParameter('preferUser', opts.preferUser).addOrderBy('distance', 'ASC');
    else q.orderBy('distance', 'ASC');
    const row = await q.limit(1).getRawOne<{ id: string; userId: string; createdAt: Date; distance: number | string }>();
    return row ? { ...row, distance: Number(row.distance) } : null;
  }

  /** Decided proofs, newest decision first, one page at a time. Filters: outcome and member handle. */
  async history(opts: { status?: string; user?: string; cursor?: string; limit?: unknown } = {}) {
    const limit = pageLimit(opts.limit);
    const cursor = decodeCursor(opts.cursor);
    const decided = 'COALESCE(p.reviewed_at, p.created_at)';
    const q = this.proofs.createQueryBuilder('p').where("p.status <> 'pending_review'");
    if (opts.status && ['approved', 'rejected', 'auto_approved'].includes(opts.status)) q.andWhere('p.status = :status', { status: opts.status });
    if (opts.user) {
      const u = await this.users.findOne({ where: { handle: opts.user.replace(/^@/, '').toLowerCase() }, select: { id: true } });
      if (!u) return { items: [], next: null };
      q.andWhere('p.user_id = :uid', { uid: u.id });
    }
    if (cursor) q.andWhere(`(${decided}, p.id) < (:at, :id)`, { at: cursor.at, id: cursor.id });
    const rows = await q.orderBy(decided, 'DESC').addOrderBy('p.id', 'DESC').limit(limit + 1).getMany();
    const page = rows.slice(0, limit);
    const people = [...new Set(page.flatMap((r) => [r.userId, r.reviewedById].filter((x): x is string => Boolean(x))))];
    const [users, challenges] = await Promise.all([
      people.length ? this.users.find({ where: { id: In(people) }, select: { id: true, name: true, handle: true, hue: true, avatarUrl: true } }) : [],
      page.length ? this.challenges.find({ where: { id: In([...new Set(page.map((r) => r.challengeId))]) }, select: { id: true, title: true, slug: true } }) : [],
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const challengeById = new Map(challenges.map((c) => [c.id, c]));
    const last = page[page.length - 1];
    return {
      items: page.map((r) => {
        const u = userById.get(r.userId);
        const by = r.reviewedById ? userById.get(r.reviewedById) : null;
        return {
          ...this.view(r),
          user: u ? { name: u.name, handle: u.handle, hue: u.hue, avatarUrl: u.avatarUrl } : { name: 'Deleted member', handle: '', hue: 0, avatarUrl: null },
          challenge: challengeById.get(r.challengeId)?.title ?? '',
          challengeSlug: challengeById.get(r.challengeId)?.slug ?? null,
          reviewedAt: (r.reviewedAt ?? r.createdAt).toISOString(),
          reviewer: by ? { name: by.name, handle: by.handle } : null,
        };
      }),
      next: rows.length > limit && last ? encodeCursor(last.reviewedAt ?? last.createdAt, last.id) : null,
    };
  }

  /** Everything a reviewer needs to inspect one proof: camera facts, the stored file, checks and the closest match. */
  async details(id: string) {
    const p = await this.proofs.findOneBy({ id });
    if (!p) throw notFound('proof');
    const isVideo = p.payload?.media === 'video';
    const [user, challenge, stored, match] = await Promise.all([
      this.users.findOne({ where: { id: p.userId }, select: { id: true, name: true, handle: true } }),
      this.challenges.findOne({ where: { id: p.challengeId }, select: { id: true, title: true, slug: true } }),
      this.storedFacts(p.fileKey, isVideo ? ((p.payload.bytes as number | undefined) ?? null) : undefined),
      p.kind === 'photo' && p.phash && p.phash.length === 16 ? this.closestPhoto(p.phash, new Date(p.createdAt.getTime() - 45 * 86_400_000), { excludeId: p.id, preferUser: p.userId }) : null,
    ]);
    const [matchProof, matchUser] = match
      ? await Promise.all([
          this.proofs.findOne({ where: { id: match.id }, select: { id: true, status: true, createdAt: true, period: true, challengeId: true } }),
          this.users.findOne({ where: { id: match.userId }, select: { id: true, name: true, handle: true } }),
        ])
      : [null, null];
    return {
      id: p.id,
      kind: p.kind,
      media: isVideo ? ('video' as const) : p.kind === 'photo' ? ('photo' as const) : null,
      day: p.period + 1,
      status: p.status,
      submitted: p.createdAt.toISOString(),
      takenAt: p.takenAt?.toISOString() ?? null,
      note: p.note || null,
      code: (p.payload?.code as string | undefined) ?? null,
      flags: p.flags,
      user: user ? { name: user.name, handle: user.handle } : null,
      challenge: challenge ? { title: challenge.title, slug: challenge.slug } : null,
      /** Camera facts read from the original upload. Null for photos sent before these were kept. */
      original: (p.payload?.meta as PhotoMeta | undefined) ?? null,
      stored,
      fingerprint: p.kind === 'photo' ? p.phash : null,
      autoReview: (p.payload?.autoReview as AutoReviewView | undefined) ?? null,
      match:
        match && matchProof
          ? {
              id: match.id,
              sameUser: match.userId === p.userId,
              similarity: Math.round((1 - match.distance / 64) * 100),
              submitted: matchProof.createdAt.toISOString(),
              status: matchProof.status,
              day: matchProof.period + 1,
              sameChallenge: matchProof.challengeId === p.challengeId,
              user: matchUser ? { name: matchUser.name, handle: matchUser.handle } : null,
            }
          : null,
    };
  }

  /** Size and format of the stored copy (photos are re-encoded, so this differs from the original). */
  private async storedFacts(key: string | null, videoBytes?: number | null) {
    if (!key) return null;
    if (videoBytes !== undefined) return { format: mimeOf(key), bytes: videoBytes, width: null, height: null };
    try {
      const data = await this.storage.get(key);
      const m = await sharp(data).metadata();
      return { format: m.format ?? mimeOf(key), bytes: data.length, width: m.width ?? null, height: m.height ?? null };
    } catch {
      return null;
    }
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
      /** The code the photo should show, for whoever reviews it */
      code: (r.payload?.code as string | undefined) ?? undefined,
    };
  }
}

/** Great-circle distance in metres. */
export function metresBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}
