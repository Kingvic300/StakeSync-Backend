import { fetchJson, ProviderUnavailable } from '../../../common/http.js';

// LeetCode has no official API. Its public GraphQL endpoint is free and needs no key, but it is
// unofficial: if it changes or blocks us, checks become "unavailable" (never a miss) and an admin
// can declare an outage.
const URL_ = 'https://leetcode.com/graphql';

async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetchJson<{ data?: T; errors?: { message: string }[] }>(URL_, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: 'https://leetcode.com', 'User-Agent': 'Mozilla/5.0 (compatible; Stake-Sync)' },
    body: JSON.stringify({ query, variables }),
    provider: 'leetcode',
  });
  if (!res.data) throw new ProviderUnavailable('leetcode', res.errors?.[0]?.message ?? 'empty response');
  return res.data;
}

export interface LeetCodeProfile {
  username: string;
  aboutMe: string;
  solved: { All: number; Easy: number; Medium: number; Hard: number };
}

export async function leetcodeProfile(username: string): Promise<LeetCodeProfile | null> {
  const d = await gql<{
    matchedUser: null | { username: string; profile: { aboutMe: string | null }; submitStatsGlobal: { acSubmissionNum: { difficulty: string; count: number }[] } };
  }>(
    `query($u:String!){ matchedUser(username:$u){ username profile{ aboutMe } submitStatsGlobal{ acSubmissionNum{ difficulty count } } } }`,
    { u: username },
  );
  if (!d.matchedUser) return null;
  const counts = Object.fromEntries(d.matchedUser.submitStatsGlobal.acSubmissionNum.map((x) => [x.difficulty, x.count]));
  return {
    username: d.matchedUser.username,
    aboutMe: d.matchedUser.profile.aboutMe ?? '',
    solved: { All: counts.All ?? 0, Easy: counts.Easy ?? 0, Medium: counts.Medium ?? 0, Hard: counts.Hard ?? 0 },
  };
}

export interface AcceptedSubmission {
  id: string;
  title: string;
  titleSlug: string;
  at: Date;
}

/** The most recent accepted submissions (LeetCode returns at most 20). */
export async function leetcodeRecentAccepted(username: string): Promise<AcceptedSubmission[]> {
  const d = await gql<{ recentAcSubmissionList: { id: string; title: string; titleSlug: string; timestamp: string }[] | null }>(
    `query($u:String!,$n:Int!){ recentAcSubmissionList(username:$u, limit:$n){ id title titleSlug timestamp } }`,
    { u: username, n: 20 },
  );
  return (d.recentAcSubmissionList ?? []).map((s) => ({ id: s.id, title: s.title, titleSlug: s.titleSlug, at: new Date(Number(s.timestamp) * 1000) }));
}

const difficultyCache = new Map<string, string>();

export async function leetcodeDifficulty(slug: string) {
  const hit = difficultyCache.get(slug);
  if (hit) return hit;
  const d = await gql<{ question: { difficulty: string } | null }>(`query($s:String!){ question(titleSlug:$s){ difficulty } }`, { s: slug });
  const diff = d.question?.difficulty ?? 'Easy';
  difficultyCache.set(slug, diff);
  return diff;
}
