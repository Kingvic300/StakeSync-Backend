import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';

/**
 * Keyset pagination. A cursor is the last row's sort value and id, base64url-encoded. The next page
 * starts right after that row (no OFFSET), so a page costs the same however deep someone goes.
 * Timestamps travel as Postgres text with microseconds: a JS Date keeps only milliseconds, which
 * could skip or repeat rows written in the same millisecond.
 */
export interface Page<T> {
  items: T[];
  next: string | null;
}

export const pageLimit = (limit: unknown, max = 100, fallback = 50) => {
  const n = Number(limit);
  return Number.isFinite(n) && n >= 1 ? Math.min(max, Math.floor(n)) : fallback;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const NUMBER = /^-?\d+(\.\d+)?$/;

export function encodeKey(value: string, id: string) {
  return Buffer.from(JSON.stringify([value, id])).toString('base64url');
}

export function decodeKey(cursor: string | undefined | null, kind: 'time' | 'number' = 'time'): { value: string; id: string } | null {
  if (!cursor || cursor.length > 300) return null;
  try {
    const [value, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as unknown[];
    if (typeof value !== 'string' || typeof id !== 'string' || !UUID.test(id)) return null;
    if (kind === 'time' ? !STAMP.test(value) : !NUMBER.test(value)) return null;
    return { value, id };
  } catch {
    return null;
  }
}

/** Postgres text for a timestamptz expression, microseconds and UTC, matching what decodeKey accepts. */
export const stampSql = (expr: string) => `to_char((${expr}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * One page of a query builder, ordered by `key` (a timestamptz or numeric SQL expression, never null)
 * then `id`, both in `dir`. Don't use with joins that select relations: rows must map 1:1 to entities.
 */
export async function keysetPage<E extends ObjectLiteral>(
  qb: SelectQueryBuilder<E>,
  o: { key: string; id: string; dir?: 'ASC' | 'DESC'; numeric?: boolean; cursor?: string; limit?: unknown; max?: number; fallback?: number },
): Promise<{ rows: E[]; next: string | null }> {
  const limit = pageLimit(o.limit, o.max ?? 100, o.fallback ?? 50);
  const dir = o.dir ?? 'DESC';
  const c = decodeKey(o.cursor, o.numeric ? 'number' : 'time');
  if (c) {
    qb.andWhere(`(${o.key}, ${o.id}) ${dir === 'DESC' ? '<' : '>'} (CAST(:keysetValue AS ${o.numeric ? 'numeric' : 'timestamptz'}), CAST(:keysetId AS uuid))`, {
      keysetValue: c.value,
      keysetId: c.id,
    });
  }
  qb.addSelect(o.numeric ? `(${o.key})::text` : stampSql(o.key), 'keyset_value')
    .addSelect(`(${o.id})::text`, 'keyset_id')
    .orderBy(o.key, dir)
    .addOrderBy(o.id, dir)
    .limit(limit + 1);
  const { raw, entities } = await qb.getRawAndEntities<{ keyset_value: string; keyset_id: string }>();
  const more = entities.length > limit;
  const last = more ? raw[limit - 1] : undefined;
  return { rows: entities.slice(0, limit), next: last ? encodeKey(last.keyset_value, last.keyset_id) : null };
}
