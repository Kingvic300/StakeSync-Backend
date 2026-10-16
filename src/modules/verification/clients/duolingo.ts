import { fetchJson, ProviderAuthError } from '../../../common/http.js';

// Duolingo has no official API. Its public profile endpoint is free and needs no key, but it is
// unofficial: if it changes or blocks us, checks become "unavailable" (never a miss).
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; Stake-Sync)' };

export interface DuolingoProfile {
  id: number;
  username: string;
  bio: string;
  streak: number;
  totalXp: number;
  /** Last day (YYYY-MM-DD, in the person's Duolingo timezone) the streak was extended. */
  streakEnd: string | null;
}

export async function duolingoProfile(username: string): Promise<DuolingoProfile | null> {
  const fields = 'users{id,username,bio,streak,totalXp,streakData}';
  const res = await fetchJson<{
    users?: { id: number; username: string; bio?: string; streak?: number; totalXp?: number; streakData?: { currentStreak?: { endDate?: string } | null } }[];
  }>(`https://www.duolingo.com/2017-06-30/users?${new URLSearchParams({ username, fields })}`, { headers: UA, provider: 'duolingo' });
  const u = res.users?.find((x) => x.username.toLowerCase() === username.toLowerCase());
  if (!u) return null;
  return { id: u.id, username: u.username, bio: u.bio ?? '', streak: u.streak ?? 0, totalXp: u.totalXp ?? 0, streakEnd: u.streakData?.currentStreak?.endDate ?? null };
}

/** For checks: a renamed or deleted account needs a reconnect, like rejected credentials. */
export async function duolingoProfileOrReconnect(username: string) {
  const p = await duolingoProfile(username);
  if (!p) throw new ProviderAuthError('duolingo');
  return p;
}
