import { fetchJson, fetchText, ProviderUnavailable } from '../../../common/http.js';
import { AppError } from '../../../common/errors.js';

// Public posts, read from the link a person pastes. None of these needs a key:
//  - X: the syndication endpoint X's own embeds use (unofficial)
//  - LinkedIn: the public embed page of a post (unofficial, parsed from HTML)
//  - Bluesky: the official public AppView API
//  - TikTok: the official oEmbed endpoint
// When the posting time isn't returned, it comes from the post ID: X, LinkedIn and TikTok IDs all
// start with a timestamp, so it can't be edited after posting.

export const POST_PLATFORMS = ['x', 'linkedin', 'bluesky', 'tiktok'] as const;
export type PostPlatform = (typeof POST_PLATFORMS)[number];

export const PLATFORM_LABELS: Record<PostPlatform, string> = { x: 'X', linkedin: 'LinkedIn', bluesky: 'Bluesky', tiktok: 'TikTok' };

/**
 * TikTok's oEmbed stopped returning the author and caption (checked 2026-11-04), so a post can't
 * be tied to a person. Off until a working source is in place; TIKTOK_POSTS_ENABLED=true turns it back on.
 */
export const tiktokEnabled = () => process.env.TIKTOK_POSTS_ENABLED === 'true';

/** Platforms a new post challenge may use. */
export const livePostPlatforms = (): PostPlatform[] => POST_PLATFORMS.filter((p) => p !== 'tiktok' || tiktokEnabled());

export interface PublicPost {
  platform: PostPlatform;
  /** Stable ID, used to stop one post counting twice. */
  id: string;
  url: string;
  /** Lowercase handle or profile name of the author, as the platform shows it. */
  author: string;
  /** Platform account ID when there is one, so a renamed account stays the same account. */
  authorId: string;
  text: string;
  postedAt: Date;
}

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36' };

const badLink = () =>
  new AppError('bad_post_link', 'That doesn’t look like a link to a post on X, LinkedIn, Bluesky or TikTok. Open the post, tap Share, copy the link and paste it here.');
const notPublic = (site: string) => new AppError('post_not_found', `We couldn’t open that ${site} post. Check that it’s public and not deleted, then try again.`);

type LinkedInKind = 'activity' | 'ugcPost' | 'share';

/**
 * LinkedIn's share button often gives a short lnkd.in link. Follow its one redirect, and only
 * accept it when it lands on linkedin.com.
 */
async function expandShortLink(raw: string): Promise<string> {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return raw;
  }
  if (u.hostname !== 'lnkd.in') return raw;
  let res: Response;
  try {
    res = await fetch(u, { redirect: 'manual', headers: UA, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new ProviderUnavailable('post', e instanceof Error ? e.message : 'network error');
  }
  const to = res.headers.get('location');
  if (!to) throw notPublic('LinkedIn');
  const target = new URL(to, u);
  if (!/(^|\.)linkedin\.com$/.test(target.hostname)) throw badLink();
  return target.toString();
}

/** Which platform a link is on, and the IDs in it. Throws a friendly error for anything else. */
export function parsePostUrl(raw: string): { platform: PostPlatform; id: string; handle?: string; kind?: LinkedInKind } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw badLink();
  }
  const host = u.hostname.replace(/^(www|mobile|m)\./, '');
  const path = u.pathname;
  let m: RegExpMatchArray | null;
  if ((host === 'x.com' || host === 'twitter.com') && (m = path.match(/^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{1,25})/))) {
    return { platform: 'x', id: m[2], handle: m[1].toLowerCase() };
  }
  if (host === 'linkedin.com') {
    // Share links use /posts/<name>_<words>-ugcPost-<id>-xxxx or -activity-<id>-; feed links use urn:li:<kind>:<id>.
    m = path.match(/(activity|ugcPost|share)[-:](\d{15,25})/);
    if (m) return { platform: 'linkedin', id: m[2], kind: m[1] as LinkedInKind };
  }
  if (host === 'bsky.app' && (m = path.match(/^\/profile\/([^/]+)\/post\/([a-z0-9]{8,20})/))) {
    return { platform: 'bluesky', id: m[2], handle: decodeURIComponent(m[1]).toLowerCase() };
  }
  if (host === 'tiktok.com' && (m = path.match(/^\/@([A-Za-z0-9_.]{1,30})\/(?:video|photo)\/(\d{10,25})/))) {
    return { platform: 'tiktok', id: m[2], handle: m[1].toLowerCase() };
  }
  throw badLink();
}

/** Time encoded in a snowflake-style ID: `shift` bits of sequence, then milliseconds since `epoch`. */
const idTime = (id: string, shift: bigint, epoch = 0n, unit = 1n) => new Date(Number((BigInt(id) >> shift) * unit + epoch));

const decode = (s: string) =>
  s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .trim();

/** Reads a public post from its link. */
export async function fetchPost(raw: string): Promise<PublicPost> {
  const link = parsePostUrl(await expandShortLink(raw));
  if (link.platform === 'tiktok' && !tiktokEnabled()) throw new AppError('provider_off', 'TikTok posts can’t be checked yet. Post on X, LinkedIn or Bluesky instead.');
  const missing = (e: unknown) => {
    if (e instanceof Error && /HTTP (400|404|410)/.test(e.message)) throw notPublic(PLATFORM_LABELS[link.platform]);
    throw e;
  };

  if (link.platform === 'x') {
    // The token X's embed script sends; the endpoint checks it's present and well formed.
    const token = ((Number(link.id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
    const t = await fetchJson<{ id_str?: string; text?: string; note_tweet?: { text?: string }; created_at?: string; user?: { id_str: string; screen_name: string } }>(
      `https://cdn.syndication.twimg.com/tweet-result?${new URLSearchParams({ id: link.id, token })}`,
      { headers: UA, provider: 'post' },
    ).catch(missing);
    if (!t?.user || !t.id_str) throw notPublic('X');
    return {
      platform: 'x',
      id: t.id_str,
      url: `https://x.com/${t.user.screen_name}/status/${t.id_str}`,
      author: t.user.screen_name.toLowerCase(),
      authorId: t.user.id_str,
      text: t.note_tweet?.text ?? t.text ?? '',
      postedAt: t.created_at ? new Date(t.created_at) : idTime(t.id_str, 22n, 1288834974657n),
    };
  }

  if (link.platform === 'linkedin') {
    const html = await fetchText(`https://www.linkedin.com/embed/feed/update/urn:li:${link.kind ?? 'activity'}:${link.id}`, { headers: UA, provider: 'post' }).catch(missing);
    const text = html.match(/data-test-id="main-feed-activity-embed-card__commentary"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? html.match(/commentary[^>]*>([\s\S]*?)<\/p>/)?.[1];
    const author = html.match(/linkedin\.com\/in\/([A-Za-z0-9_%-]{2,100})/)?.[1];
    if (text === undefined || !author) throw notPublic('LinkedIn');
    const vanity = decodeURIComponent(author).toLowerCase();
    // One post has a ugcPost and an activity ID; keep the activity one so both links count as the same post.
    const activity = link.kind === 'activity' ? link.id : (html.match(/urn:li:activity:(\d{15,25})/)?.[1] ?? link.id);
    return {
      platform: 'linkedin',
      id: activity,
      url: `https://www.linkedin.com/feed/update/urn:li:activity:${activity}/`,
      author: vanity,
      authorId: vanity,
      text: decode(text),
      postedAt: idTime(link.id, 22n),
    };
  }

  if (link.platform === 'bluesky') {
    const api = 'https://public.api.bsky.app/xrpc';
    const did = link.handle!.startsWith('did:')
      ? link.handle!
      : (await fetchJson<{ did: string }>(`${api}/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(link.handle!)}`, { provider: 'post' }).catch(missing)).did;
    const r = await fetchJson<{ posts: { uri: string; author: { did: string; handle: string }; record: { text?: string }; indexedAt: string }[] }>(
      `${api}/app.bsky.feed.getPosts?uris=${encodeURIComponent(`at://${did}/app.bsky.feed.post/${link.id}`)}`,
      { provider: 'post' },
    ).catch(missing);
    const p = r.posts[0];
    if (!p) throw notPublic('Bluesky');
    // indexedAt is when Bluesky saw the post; the record's own createdAt is set by the app and can be backdated.
    return { platform: 'bluesky', id: `${p.author.did}/${link.id}`, url: `https://bsky.app/profile/${p.author.handle}/post/${link.id}`, author: p.author.handle.toLowerCase(), authorId: p.author.did, text: p.record.text ?? '', postedAt: new Date(p.indexedAt) };
  }

  // TikTok's oEmbed answers 503 now and then; one retry clears most of them.
  const oembed = () =>
    fetchJson<{ title?: string; author_url?: string; author_unique_id?: string }>(
      `https://www.tiktok.com/oembed?url=${encodeURIComponent(`https://www.tiktok.com/@${link.handle}/video/${link.id}`)}`,
      { headers: UA, provider: 'post' },
    );
  const o = await oembed()
    .catch(async (e: unknown) => {
      if (!(e instanceof ProviderUnavailable)) throw e;
      await new Promise((r) => setTimeout(r, 800));
      return oembed();
    })
    .catch(missing);
  const handle = (o.author_unique_id ?? o.author_url?.match(/@([^/?]+)/)?.[1])?.toLowerCase();
  if (!handle) throw notPublic('TikTok');
  return { platform: 'tiktok', id: link.id, url: `https://www.tiktok.com/@${handle}/video/${link.id}`, author: handle, authorId: handle, text: o.title ?? '', postedAt: idTime(link.id, 32n, 0n, 1000n) };
}

/** True when `text` contains the required tag or phrase, ignoring case and a leading #. */
export function hasTag(text: string, tag: string) {
  const t = tag.trim().toLowerCase();
  const body = text.toLowerCase();
  return body.includes(t) || (t.startsWith('#') && body.includes(t.slice(1)));
}

/** True when the post says it's day `n` ("Day 12", "day 12/100", "D12", "#Day12"). */
export function saysDay(text: string, n: number) {
  return new RegExp(`(^|[^a-z0-9])(day|d)\\s*#?\\s*${n}(?![0-9])`, 'i').test(text);
}
