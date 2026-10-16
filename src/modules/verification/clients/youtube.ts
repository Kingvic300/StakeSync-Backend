import { fetchText, ProviderAuthError } from '../../../common/http.js';

// YouTube without an API key: the channel page (for the ID and the description, where the
// ownership code goes) and the channel's public RSS feed (the latest 15 uploads, Shorts included,
// with publish times). Both are unofficial in the sense that they aren't the Data API.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
// Skips the EU cookie-consent interstitial, which otherwise replaces the page.
const CONSENT = 'SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg; CONSENT=YES+1';

export interface YoutubeChannel {
  id: string;
  handle: string;
  title: string;
  description: string;
}

const decode = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** "@name", "name" or a channel link → the handle to look up. */
export function youtubeHandle(input: string) {
  const s = input.trim();
  const m = s.match(/youtube\.com\/(@[\w.-]+)/i);
  return (m ? m[1] : s.startsWith('@') ? s : `@${s}`).toLowerCase();
}

export async function youtubeChannel(input: string): Promise<YoutubeChannel | null> {
  const handle = youtubeHandle(input);
  const html = await fetchText(`https://www.youtube.com/${encodeURIComponent(handle).replace('%40', '@')}/about`, {
    headers: { 'User-Agent': UA, Cookie: CONSENT, 'Accept-Language': 'en' },
    provider: 'youtube',
  }).catch((e: unknown) => {
    if (e instanceof Error && /HTTP 404/.test(e.message)) return null;
    throw e;
  });
  if (!html) return null;
  const id = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)?.[1] ?? html.match(/"externalId":"(UC[\w-]{22})"/)?.[1];
  if (!id) return null;
  return {
    id,
    handle,
    title: decode(html.match(/<meta property="og:title" content="([^"]*)"/)?.[1] ?? handle),
    description: decode(html.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ?? ''),
  };
}

export interface YoutubeUpload {
  id: string;
  title: string;
  publishedAt: Date;
}

/** The latest uploads (YouTube's feed holds 15). A channel that's gone needs a reconnect. */
export async function youtubeUploads(channelId: string): Promise<YoutubeUpload[]> {
  const xml = await fetchText(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, { headers: { 'User-Agent': UA }, provider: 'youtube' }).catch((e: unknown) => {
    if (e instanceof Error && /HTTP 404/.test(e.message)) throw new ProviderAuthError('youtube');
    throw e;
  });
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => ({
    id: e.match(/<yt:videoId>([^<]+)/)?.[1] ?? '',
    title: decode(e.match(/<title>([^<]*)/)?.[1] ?? ''),
    publishedAt: new Date(e.match(/<published>([^<]+)/)?.[1] ?? 0),
  }));
}
