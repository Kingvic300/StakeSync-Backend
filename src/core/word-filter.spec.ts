import { describe, expect, it, vi } from 'vitest';
import { WordFilterService } from './word-filter.service.js';

describe('Shared flagged-word filter', () => {
  const setup = (words: string[]) => {
    const settings = { get: vi.fn(async () => words), set: vi.fn() };
    const inserted: Record<string, unknown>[] = [];
    const qb = { insert: () => qb, values: (v: Record<string, unknown>) => (inserted.push(v), qb), orIgnore: () => qb, execute: async () => ({ identifiers: [] }) };
    const reports = { createQueryBuilder: () => qb };
    const logs = { security: vi.fn() };
    const s = new WordFilterService(settings as never, {} as never, logs as never, reports as never);
    return { s, inserted, logs };
  };

  it('lets clean messages through and refuses flagged ones wherever they are written', async () => {
    const { s, logs } = setup(['scam']);
    await expect(s.check('u1', 'Great work today', 'Acme messages')).resolves.toBeUndefined();
    await expect(s.check('u1', 'this is a sc4m', 'Acme messages')).rejects.toMatchObject({ response: { code: 'message_blocked' } });
    expect(logs.security).toHaveBeenCalledWith('flagged_word', expect.stringContaining('Acme messages'), { userId: 'u1' }, expect.objectContaining({ word: 'scam' }), 'warn');
  });

  it('reports someone who keeps trying, on the third attempt in a day', async () => {
    const { s, inserted } = setup(['scam']);
    for (let i = 0; i < 3; i++) await s.check('u2', 'scam', 'Acme announcements').catch(() => undefined);
    expect(inserted).toEqual([expect.objectContaining({ kind: 'account', subjectUserId: 'u2', reason: 'Flagged words' })]);
  });
});
