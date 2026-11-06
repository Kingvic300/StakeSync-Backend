import { AccountFlagsService } from './account-flags.service.js';

function setup(status: string, appeals: Record<string, unknown>[] = []) {
  const user = { id: 'u1', handle: 'victor', name: 'Victor', hue: 1, avatarUrl: null, status, statusReason: status === 'restricted' ? 'a request tried to change protected values (credits)' : null };
  const users = {
    findOneBy: vi.fn(async () => ({ ...user })),
    findOneByOrFail: vi.fn(async () => ({ ...user })),
    findBy: vi.fn(async () => [user]),
    update: vi.fn(async (where: { status?: string }, patch: Record<string, unknown>) => {
      if (where.status && where.status !== user.status) return { affected: 0 };
      Object.assign(user, patch);
      return { affected: 1 };
    }),
  };
  const flags = { findOne: vi.fn(async () => null), update: vi.fn(async () => ({ affected: 1 })), save: vi.fn(async (x: unknown) => x), create: vi.fn((x: unknown) => x) };
  const signals = { find: vi.fn(async () => []) };
  const rows = [...appeals];
  const appealsRepo = {
    findOne: vi.fn(async () => rows.at(-1) ?? null),
    findOneBy: vi.fn(async ({ id }: { id: string }) => rows.find((r) => r.id === id) ?? null),
    find: vi.fn(async () => rows),
    create: vi.fn((x: Record<string, unknown>) => ({ id: `a${rows.length + 1}`, status: 'pending', createdAt: new Date(), decidedAt: null, decision: null, ...x })),
    save: vi.fn(async (x: Record<string, unknown>) => (rows.push(x), x)),
    update: vi.fn(async ({ id, status: s }: { id: string; status: string }, patch: Record<string, unknown>) => {
      const r = rows.find((x) => x.id === id && x.status === s);
      if (!r) return { affected: 0 };
      Object.assign(r, patch);
      return { affected: 1 };
    }),
  };
  const risk = { addSignal: vi.fn() };
  const notifications = { notify: vi.fn() };
  const logs = { security: vi.fn(), app: vi.fn(), error: vi.fn() };
  const audit = { log: vi.fn() };
  const svc = new AccountFlagsService(users as never, flags as never, signals as never, appealsRepo as never, risk as never, notifications as never, logs as never, audit as never);
  return { svc, user, flags, risk, notifications, logs, rows };
}

const tamper = { userId: 'u1', event: 'unexpected_fields', reason: 'a request tried to change protected values (credits)', requestId: 'req-1' };

describe('AccountFlagsService', () => {
  it('restricts an active account at once, opens a case and tells the owner why, with an appeal link', async () => {
    const { svc, user, flags, risk, notifications, logs } = setup('active');
    await svc.flagForTampering(tamper);
    expect(user.status).toBe('restricted');
    expect(user.statusReason).toBe(tamper.reason);
    expect(risk.addSignal).toHaveBeenCalledWith('u1', 'tampering', tamper.reason, 100, 'tamper:unexpected_fields:req-1');
    expect(flags.save).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', status: 'restricted' }));
    expect(logs.security).toHaveBeenCalledWith('account_flagged', expect.any(String), expect.objectContaining({ userId: 'u1' }), expect.anything(), 'error');
    expect(notifications.notify).toHaveBeenCalledWith('u1', expect.objectContaining({ title: 'Your account has been flagged', href: '/appeal', email: true }));
    expect(notifications.notify.mock.calls[0][1].body).toContain(tamper.reason);
  });

  it('only adds evidence to an account that is already restricted or suspended', async () => {
    for (const status of ['restricted', 'suspended']) {
      const { svc, user, risk, notifications } = setup(status);
      await svc.flagForTampering(tamper);
      expect(user.status).toBe(status);
      expect(risk.addSignal).toHaveBeenCalled();
      expect(notifications.notify).not.toHaveBeenCalled();
    }
  });

  it('takes one appeal at a time from a flagged account', async () => {
    const { svc } = setup('restricted');
    const s = await svc.appeal('u1', 'I was testing the form, I did not mean to change anything.');
    expect(s.appeal).toMatchObject({ status: 'pending' });
    expect(s.canAppeal).toBe(false);
    await expect(svc.appeal('u1', 'Another appeal with enough characters.')).rejects.toMatchObject({ response: { code: 'appeal_pending' } });
  });

  it("refuses an appeal when the account isn't flagged", async () => {
    const { svc } = setup('active');
    await expect(svc.appeal('u1', 'Nothing is wrong but I am appealing anyway.')).rejects.toMatchObject({ response: { code: 'not_flagged' } });
  });

  it('approving reinstates the account and tells the member', async () => {
    const { svc, user, flags, notifications } = setup('restricted');
    const s = await svc.appeal('u1', 'I was testing the form, I did not mean to change anything.');
    await svc.decide('admin', s.appeal!.id, true, 'Looks like an honest mistake.');
    expect(user.status).toBe('active');
    expect(flags.update).toHaveBeenCalledWith({ userId: 'u1', status: 'restricted' }, expect.objectContaining({ status: 'cleared' }));
    expect(notifications.notify).toHaveBeenLastCalledWith('u1', expect.objectContaining({ title: 'Your appeal was approved' }));
  });

  it('denying keeps the flag, shares the note, and waits a week before another appeal', async () => {
    const { svc, user, notifications } = setup('restricted');
    const s = await svc.appeal('u1', 'I was testing the form, I did not mean to change anything.');
    await svc.decide('admin', s.appeal!.id, false, 'The requests were repeated many times.');
    expect(user.status).toBe('restricted');
    expect(notifications.notify).toHaveBeenLastCalledWith('u1', expect.objectContaining({ title: 'Your appeal was not approved' }));
    const after = await svc.standing('u1');
    expect(after.canAppeal).toBe(false);
    expect(after.appealAgainAt).not.toBeNull();
    await expect(svc.decide('admin', s.appeal!.id, true, 'Changed my mind')).rejects.toMatchObject({ response: { code: 'already_decided' } });
  });
});
