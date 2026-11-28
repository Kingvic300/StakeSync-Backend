import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import sharp from 'sharp';
import { Repository } from 'typeorm';
import { errMsg } from '../../common/errors.js';
import { StorageService } from '../../core/storage.service.js';
import { Challenge, Participant } from '../challenges/entities/challenge.entities.js';
import { User } from '../users/entities/user.entities.js';
import { Organization } from '../organizations/entities/organization.entities.js';

const ordinal = (n: number) => {
  const v = n % 100;
  return `${n}${['th', 'st', 'nd', 'rd'][(v - 20) % 10] || ['th', 'st', 'nd', 'rd'][v] || 'th'}`;
};

/** Card size the big messaging apps and social sites expect. */
export const CARD = { width: 1200, height: 630 };
/** Stake-Sync ground colour, behind organization logos. */
const GROUND = { r: 241, g: 243, b: 246 };

export interface Preview {
  title: string;
  description: string;
  /** Absolute URL of a 1200×630 JPEG, or null for the default Stake-Sync card. */
  image: string | null;
}

/** A small time-limited memo: concurrent callers share one promise; failures aren't kept. */
function cached<T>(map: Map<string, { at: number; p: Promise<T> }>, key: string, ttl: number, make: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = map.get(key);
  if (hit && now - hit.at < ttl) return hit.p;
  const p = make();
  map.set(key, { at: now, p });
  p.catch(() => map.delete(key));
  if (map.size > 300) for (const [k, v] of map) if (now - v.at >= ttl || map.size > 300) map.delete(k);
  return p;
}

const finishId = (path: string) => /[?&]finish=([0-9a-f-]{36})(?:&|$)/i.exec(path)?.[1];

type Target = { kind: 'challenge'; c: Challenge } | { kind: 'org'; o: Organization } | null;

const DEFAULT: Preview = {
  title: 'Stake-Sync',
  description: 'Put money behind your goals, prove you followed through, and earn rewards.',
  image: null,
};

/**
 * What a shared link looks like in WhatsApp, iMessage, Slack, X and the rest. Only shows what the
 * person sharing could already show: invite links reveal their challenge or organization, public
 * pages show themselves, private ones stay generic.
 */
@Injectable()
export class PreviewsService {
  private readonly log = new Logger('Previews');
  /**
   * Bots give up after a few seconds (X especially), and a card means DB reads, a banner download and
   * a sharp render. So answers are kept briefly, and the image starts rendering as soon as the page's
   * tags are asked for: by the time the bot fetches the image it's ready, or at least under way.
   */
  private readonly metaCache = new Map<string, { at: number; p: Promise<Preview> }>();
  private readonly imageCache = new Map<string, { at: number; p: Promise<Buffer | null> }>();

  constructor(
    @InjectRepository(Challenge) private readonly challenges: Repository<Challenge>,
    @InjectRepository(Organization) private readonly orgs: Repository<Organization>,
    @InjectRepository(Participant) private readonly participants: Repository<Participant>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
  ) {}

  /** The challenge or organization a shared path points at, if it may be shown. */
  private async target(path: string): Promise<Target> {
    const m = /^\/(i|join|c|orgs)\/([\w-]{1,120})\/?$/.exec(path.split('?')[0]);
    if (!m) return null;
    const [, kind, key] = m;
    if (kind === 'i' || kind === 'join') {
      // An invite code: the person sharing it is inviting you in, so its challenge or org shows.
      const code = key.toUpperCase();
      const c = await this.challenges.findOneBy({ inviteCode: code });
      if (c && c.status !== 'cancelled' && !c.moderationHold) return { kind: 'challenge', c };
      const o = await this.orgs.findOneBy({ inviteCode: code });
      return o && o.verification !== 'rejected' ? { kind: 'org', o } : null;
    }
    if (kind === 'c') {
      const c = await this.challenges.findOneBy({ slug: key });
      return c && c.privacy === 'public' && !c.moderationHold && c.status !== 'cancelled' ? { kind: 'challenge', c } : null;
    }
    const o = await this.orgs.findOneBy({ slug: key });
    return o && o.verification !== 'rejected' ? { kind: 'org', o } : null;
  }

  /** forPath, kept for two minutes. */
  meta(path: string): Promise<Preview> {
    return cached(this.metaCache, path, 120_000, async () => {
      const m = await this.forPath(path);
      // Warm the image the bot will ask for next.
      const raw = m.image ? /[?&]path=([^&]+)/.exec(m.image)?.[1] : undefined;
      const q = raw ? decodeURIComponent(raw) : null;
      if (q) void this.cachedImage(q).catch(() => undefined);
      return m;
    });
  }

  /** image, kept for half an hour. */
  cachedImage(path: string): Promise<Buffer | null> {
    return cached(this.imageCache, path, 30 * 60_000, () => this.image(path));
  }

  async forPath(path: string): Promise<Preview> {
    const t = await this.target(path);
    if (!t) return DEFAULT;
    const api = (this.config.get<string>('apiUrl') ?? '').replace(/\/$/, '');
    const image = `${api}/api/previews/image?path=${encodeURIComponent(path.split('?')[0])}`;
    if (t.kind === 'challenge') {
      const c = t.c;
      const finish = await this.finishOf(path, c);
      if (finish) {
        // A finish share: who finished where, in which challenge. Always has a card (the rank is the point),
        // and the image link keeps ?finish= so the card shows it.
        const id = finishId(path)!;
        const card = `${api}/api/previews/image?path=${encodeURIComponent(`${path.split('?')[0]}?finish=${id}`)}`;
        return { title: `${finish.name} finished ${ordinal(finish.rank)} in ${c.title} · Stake-Sync`, description: `${ordinal(finish.rank)} place. ${c.summary || c.requirement}`, image: card };
      }
      return { title: `${c.title} · Stake-Sync`, description: c.summary || c.requirement, image: c.bannerUrl ? image : null };
    }
    const o = t.o;
    return {
      title: `Join ${o.name} on Stake-Sync`,
      description: o.about?.trim() || `${o.name} runs challenges on Stake-Sync. Put something on your goals and prove you followed through.`,
      image: o.avatarUrl ? image : null,
    };
  }

  /** A finish share: `?finish=<participant id>` on a public challenge, for someone who has a placing there. */
  private async finishOf(path: string, c: Challenge): Promise<{ name: string; rank: number } | null> {
    const id = finishId(path);
    if (!id || c.privacy !== 'public') return null;
    const p = await this.participants.findOneBy({ id, challengeId: c.id });
    if (!p || !p.rank || p.rank < 1) return null;
    const u = await this.users.findOneBy({ id: p.userId });
    return { name: u?.name ?? 'Someone', rank: p.rank };
  }

  /** A 1200×630 JPEG: the challenge banner, or the organization logo on the brand ground. Null if there's nothing to show. */
  async image(path: string): Promise<Buffer | null> {
    const t = await this.target(path);
    if (t?.kind === 'challenge') {
      const c = t.c;
      const src = c.bannerUrl ? await this.load(c.bannerUrl) : null;
      const banner = src ? await sharp(src, { failOn: 'error' }).rotate().resize(CARD.width, CARD.height, { fit: 'cover', position: 'attention' }).jpeg({ quality: 84, mozjpeg: true }).toBuffer() : null;
      const finish = await this.finishOf(path, c);
      if (!finish) return banner;
      const esc = (x: string) => x.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch] ?? ch);
      const clip = (x: string, n: number) => (x.length > n ? `${x.slice(0, n - 1)}…` : x);
      const place = `${ordinal(finish.rank).toUpperCase()} PLACE`;
      if (banner) {
        // Finish share on a banner: a band across the bottom with the rank and the name.
        const band = Buffer.from(`<svg width="${CARD.width}" height="200"><rect width="${CARD.width}" height="200" fill="rgba(20,22,40,0.82)"/><text x="60" y="95" font-family="sans-serif" font-size="64" font-weight="700" fill="#FFD23F">${esc(place)}</text><text x="60" y="160" font-family="sans-serif" font-size="44" fill="#ffffff">${esc(clip(`${finish.name} · ${c.title}`, 46))}</text></svg>`);
        return sharp(banner).composite([{ input: band, top: CARD.height - 200, left: 0 }]).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
      }
      // No banner: the rank card on its own.
      const card = Buffer.from(
        `<svg width="${CARD.width}" height="${CARD.height}"><rect width="100%" height="100%" fill="#141628"/>` +
          `<text x="80" y="120" font-family="sans-serif" font-size="40" font-weight="700" fill="#8C93B8">STAKE-SYNC</text>` +
          `<text x="80" y="300" font-family="sans-serif" font-size="140" font-weight="800" fill="#FFD23F">${esc(place)}</text>` +
          `<text x="80" y="400" font-family="sans-serif" font-size="54" font-weight="700" fill="#ffffff">${esc(clip(finish.name, 36))}</text>` +
          `<text x="80" y="470" font-family="sans-serif" font-size="40" fill="#C9CDE3">${esc(clip(`in ${c.title}`, 50))}</text>` +
          `<text x="80" y="560" font-family="sans-serif" font-size="30" fill="#8C93B8">Verified finish</text></svg>`,
      );
      return sharp(card).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
    }
    const url = t?.kind === 'org' ? t.o.avatarUrl : null;
    if (!url) return null;
    const src = await this.load(url);
    if (!src) return null;
    // A logo, rounded, in the middle of the card.
    const size = 380;
    const mask = Buffer.from(`<svg width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${size * 0.22}" ry="${size * 0.22}"/></svg>`);
    const logo = await sharp(src, { failOn: 'error' })
      .rotate()
      .resize(size, size, { fit: 'cover' })
      .composite([{ input: mask, blend: 'dest-in' }])
      .png()
      .toBuffer();
    return sharp({ create: { width: CARD.width, height: CARD.height, channels: 3, background: GROUND } })
      .composite([{ input: logo, top: Math.round((CARD.height - size) / 2), left: Math.round((CARD.width - size) / 2) }])
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer();
  }

  /** Our own uploads come straight from storage; other images (e.g. a Google photo) are fetched. */
  private async load(url: string) {
    try {
      const key = this.storage.keyFromUrl(url);
      if (key) {
        const own = await this.storage.get(key).catch((e: unknown) => {
          this.log.warn(`reading ${key} from storage: ${errMsg(e)}; trying its URL`);
          return null;
        });
        if (own) return own;
      }
      if (!/^https?:\/\//.test(url)) return null;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      return buf.length <= 10 * 1024 * 1024 ? buf : null;
    } catch (e) {
      this.log.warn(`preview image ${url}: ${errMsg(e)}`);
      return null;
    }
  }
}
