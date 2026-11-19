/**
 * Keyset pagination cursors: the last row's (time, id), base64url-encoded. Pages stay fast however
 * deep someone scrolls, because the next query starts right after that row instead of using OFFSET.
 */
export function encodeCursor(at: Date, id: string) {
  return Buffer.from(`${at.toISOString()}|${id}`).toString('base64url');
}

export function decodeCursor(cursor: string | undefined | null): { at: Date; id: string } | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor.slice(0, 300), 'base64url').toString().split('|');
  const d = new Date(at ?? '');
  if (!id || Number.isNaN(d.getTime()) || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return { at: d, id };
}

export const pageLimit = (limit: unknown, max = 50, fallback = 25) => {
  const n = Number(limit);
  return Number.isFinite(n) && n >= 1 ? Math.min(max, Math.floor(n)) : fallback;
};
