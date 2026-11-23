import { describe, expect, it, vi } from 'vitest';
import { AdminLogsService } from './admin-logs.service.js';

const GROUP_ID = '32ff5001-084d-4e93-be2f-328758858702';

/** Records every builder call so the test can see the SQL pieces keysetPage produces. */
function recordingQb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const qb: Record<string, unknown> = {};
  for (const m of ['where', 'andWhere', 'addSelect', 'orderBy', 'addOrderBy', 'limit']) {
    qb[m] = vi.fn((...args: unknown[]) => {
      calls.push({ method: m, args });
      return qb;
    });
  }
  qb.getRawAndEntities = vi.fn().mockResolvedValue({ raw: [], entities: [] });
  return { qb, calls };
}

describe('admin error log lookup (regression)', () => {
  it('looking up one error by id never puts the id into the ORDER BY / SELECT SQL', async () => {
    const { qb, calls } = recordingQb();
    const groups = {
      findOneBy: vi.fn().mockResolvedValue({ id: GROUP_ID, sampleStack: null, lastRequestId: null }),
      createQueryBuilder: vi.fn(() => qb),
    };
    const logs = { find: vi.fn().mockResolvedValue([]), query: vi.fn() };
    const users = { find: vi.fn() };
    const s = new AdminLogsService(logs as never, groups as never, users as never, {} as never);

    // The result is empty here; the point is the query build, which used to throw in Postgres.
    await s.errorGroup(GROUP_ID);

    const sqlPieces = calls.flatMap((c) => c.args.filter((a): a is string => typeof a === 'string'));
    // The id must be a bound parameter, never raw SQL text.
    expect(sqlPieces.some((p) => p.includes(GROUP_ID))).toBe(false);
    // The keyset tiebreak column stays the group table column.
    expect(calls.find((c) => c.method === 'addOrderBy')?.args[0]).toBe('g.id');
  });
});
