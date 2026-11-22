import type { EntityManager } from 'typeorm';

/** A participant as the standings see them. */
export interface Standing {
  id: string;
  verifiedCount: number;
  progress: number;
  missedCount: number;
  activatedAt: Date | null;
}

/**
 * When each participant reached their current verified-day count, in ms: the moment they submitted the
 * proof for their latest verified day (or when it was decided, if no submission was recorded). On a days
 * challenge this breaks ties, so whoever got a day in first ranks higher.
 */
export async function reachedAt(manager: EntityManager, challengeId: string): Promise<Map<string, number>> {
  const rows: { participant_id: string; at: Date }[] = await manager.query(
    `SELECT v.participant_id, MAX(COALESCE(s.first_at, v.decided_at)) AS at
       FROM verifications v
       LEFT JOIN (
         SELECT participant_id, period, MIN(created_at) AS first_at
           FROM proof_submissions
          WHERE challenge_id = $1
          GROUP BY participant_id, period
       ) s ON s.participant_id = v.participant_id AND s.period = v.period
      WHERE v.challenge_id = $1 AND v.state = 'verified'
      GROUP BY v.participant_id`,
    [challengeId],
  );
  return new Map(rows.map((r) => [r.participant_id, new Date(r.at).getTime()]));
}

/**
 * Standings order: days challenges rank by verified days, then who got there first (earliest submission
 * of their latest verified day), then fewest misses, then who joined first. Count challenges rank by
 * progress, then fewest misses, then join order.
 */
export function standingCompare(mode: 'days' | 'count', reached: Map<string, number>) {
  const time = (s: Standing) => reached.get(s.id) ?? Number.POSITIVE_INFINITY;
  return (a: Standing, b: Standing): number =>
    (mode === 'days' ? b.verifiedCount - a.verifiedCount : b.progress - a.progress) ||
    (mode === 'days' ? compareNumbers(time(a), time(b)) : 0) ||
    a.missedCount - b.missedCount ||
    (a.activatedAt?.getTime() ?? 0) - (b.activatedAt?.getTime() ?? 0);
}

function compareNumbers(x: number, y: number): number {
  return x === y ? 0 : x < y ? -1 : 1;
}
