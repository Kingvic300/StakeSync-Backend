import { fetchJson, ProviderUnavailable } from '../../../common/http.js';

// Steam's official Web API. It needs a free key (STEAM_API_KEY, from steamcommunity.com/dev/apikey).
// Without one, Steam challenges can't be created and Steam can't be connected.
const API = 'https://api.steampowered.com';

export const steamEnabled = () => Boolean(process.env.STEAM_API_KEY);

function key() {
  const k = process.env.STEAM_API_KEY;
  if (!k) throw new ProviderUnavailable('steam', 'STEAM_API_KEY is not set');
  return k;
}

/** A vanity name ("gabelogannewell"), a profile link, or a 17-digit SteamID → the SteamID. */
export async function steamId(input: string): Promise<string | null> {
  const s = input.trim();
  const id = s.match(/(?:profiles\/)?(7656\d{13})/)?.[1];
  if (id) return id;
  const vanity = s.match(/steamcommunity\.com\/id\/([\w-]+)/)?.[1] ?? s;
  const r = await fetchJson<{ response: { success: number; steamid?: string } }>(
    `${API}/ISteamUser/ResolveVanityURL/v1/?${new URLSearchParams({ key: key(), vanityurl: vanity })}`,
    { provider: 'steam' },
  );
  return r.response.success === 1 ? (r.response.steamid ?? null) : null;
}

export interface SteamPlayer {
  steamid: string;
  personaname: string;
  /** Only returned for public profiles; the ownership code goes here ("Real name" in Edit Profile). */
  realname?: string;
  /** 3 = public */
  communityvisibilitystate: number;
  timecreated?: number;
}

export async function steamPlayer(id: string): Promise<SteamPlayer | null> {
  const r = await fetchJson<{ response: { players: SteamPlayer[] } }>(`${API}/ISteamUser/GetPlayerSummaries/v2/?${new URLSearchParams({ key: key(), steamids: id })}`, { provider: 'steam' });
  return r.response.players[0] ?? null;
}

/** Minutes played in one game, ever (0 if it's hidden or not owned). Steam updates it when a session ends. */
export async function steamPlaytime(id: string, appId: number) {
  type Owned = { response: { games?: { appid: number; playtime_forever: number }[] } };
  const r = await fetchJson<Owned>(
    `${API}/IPlayerService/GetOwnedGames/v1/?${new URLSearchParams({ key: key(), steamid: id, include_played_free_games: '1', 'appids_filter[0]': String(appId) })}`,
    { provider: 'steam' },
  ).catch((): Owned => ({ response: {} }));
  return r.response.games?.find((g) => g.appid === appId)?.playtime_forever ?? null;
}

/** Achievements unlocked in one game, with unlock times. Private game details read as none. */
export async function steamAchievements(id: string, appId: number) {
  type Stats = { playerstats: { success: boolean; gameName?: string; achievements?: { apiname: string; achieved: number; unlocktime: number }[] } };
  const r: Stats = await fetchJson<Stats>(
    `${API}/ISteamUserStats/GetPlayerAchievements/v1/?${new URLSearchParams({ key: key(), steamid: id, appid: String(appId) })}`,
    { provider: 'steam' },
  ).catch((e: unknown) => {
    // Steam answers 400/403 when the person doesn't own the game or hides their game details.
    if (e instanceof Error && /HTTP 400/.test(e.message)) return { playerstats: { success: false } } as Stats;
    throw e;
  });
  return {
    game: r.playerstats.gameName ?? `App ${appId}`,
    unlocked: (r.playerstats.achievements ?? []).filter((a) => a.achieved === 1).map((a) => ({ name: a.apiname, at: new Date(a.unlocktime * 1000) })),
  };
}
