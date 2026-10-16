import { fetchJson, ProviderUnavailable } from '../../../common/http.js';

// Twitch's official Helix API with an app access token. It needs a free Twitch developer app
// (TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET, from dev.twitch.tv/console). Without one, Twitch
// challenges can't be created and Twitch can't be connected.
export const twitchEnabled = () => Boolean(process.env.TWITCH_CLIENT_ID && process.env.TWITCH_CLIENT_SECRET);

let app: { token: string; until: number } | null = null;

async function token() {
  if (!twitchEnabled()) throw new ProviderUnavailable('twitch', 'TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET are not set');
  if (app && app.until > Date.now() + 60_000) return app.token;
  const r = await fetchJson<{ access_token: string; expires_in: number }>('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.TWITCH_CLIENT_ID!, client_secret: process.env.TWITCH_CLIENT_SECRET!, grant_type: 'client_credentials' }),
    provider: 'twitch',
  });
  app = { token: r.access_token, until: Date.now() + r.expires_in * 1000 };
  return app.token;
}

async function helix<T>(path: string) {
  return fetchJson<T>(`https://api.twitch.tv/helix/${path}`, { headers: { 'Client-Id': process.env.TWITCH_CLIENT_ID!, Authorization: `Bearer ${await token()}` }, provider: 'twitch' });
}

export async function twitchUser(login: string) {
  const name = login.trim().replace(/^@/, '').replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').split(/[/?]/)[0].toLowerCase();
  if (!/^\w{3,25}$/.test(name)) return null;
  const r = await helix<{ data: { id: string; login: string; display_name: string; description: string; created_at: string }[] }>(`users?login=${name}`);
  return r.data[0] ?? null;
}

/** "1h2m3s" → minutes */
const minutes = (d: string) => {
  const [, h = '0', m = '0', s = '0'] = d.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/) ?? [];
  return Number(h) * 60 + Number(m) + Number(s) / 60;
};

/**
 * Past broadcasts (VODs) that started in [from, to). Twitch only keeps them when "Store past
 * broadcasts" is on, which the connect screen asks for.
 */
export async function twitchStreams(userId: string, from: Date, to: Date) {
  const r = await helix<{ data: { id: string; created_at: string; duration: string; title: string }[] }>(`videos?user_id=${userId}&type=archive&first=50`);
  return r.data
    .map((v) => ({ id: v.id, title: v.title, startedAt: new Date(v.created_at), minutes: Math.round(minutes(v.duration)) }))
    .filter((v) => v.startedAt >= from && v.startedAt < to);
}
