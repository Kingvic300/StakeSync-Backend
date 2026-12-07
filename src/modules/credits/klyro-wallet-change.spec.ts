import { StrKey } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../common/crypto.js';
import { AuthToken } from '../auth/entities/auth.entities.js';
import { DepositAccount, PayoutAccount, Withdrawal } from '../payments/entities/payment.entities.js';
import { User } from '../users/entities/user.entities.js';

vi.mock('./klyro.js', () => ({ klyroEnabled: () => true, klyroAccount: vi.fn(async () => ({ address: null, isKlyro: true, canReceiveUsdc: true })) }));
const { klyroAccount } = await import('./klyro.js');
const { KlyroWalletChangeService } = await import('./klyro-wallet-change.service.js');

const OLD = StrKey.encodeContract(Buffer.alloc(32, 1));
const NEW = StrKey.encodeContract(Buffer.alloc(32, 2));
const U = 'u1';

/** In-memory stand-ins for the repositories the service touches. */
function world() {
  const rows = {
    users: [{ id: U, email: 'kingvic@example.com', emailVerifiedAt: new Date(), status: 'active' }] as Record<string, unknown>[],
    deposit: [{ userId: U, provider: 'klyro', address: OLD }] as Record<string, unknown>[],
    payout: [{ id: 'p1', userId: U, address: OLD, removedAt: null }] as Record<string, unknown>[],
    withdrawals: [] as Record<string, unknown>[],
    tokens: [] as Record<string, unknown>[],
  };
  // Plain values, IsNull() and In([...]) (TypeORM FindOperators carry _type and _value).
  const test = (actual: unknown, want: unknown) => {
    const op = want as { _type?: string; _value?: unknown } | null;
    if (op && typeof op === 'object' && op._type === 'isNull') return actual == null;
    if (op && typeof op === 'object' && op._type === 'in') return (op._value as unknown[]).includes(actual);
    return actual === want;
  };
  const match = (r: Record<string, unknown>, w: Record<string, unknown>) => Object.entries(w).every(([k, v]) => test(r[k], v));
  const repo = (list: Record<string, unknown>[]) => ({
    findOneBy: async (w: Record<string, unknown>) => list.find((r) => match(r, w)) ?? null,
    findOneByOrFail: async (w: Record<string, unknown>) => list.find((r) => match(r, w))!,
    countBy: async (w: Record<string, unknown>) => list.filter((r) => match(r, w)).length,
    update: async (w: Record<string, unknown>, set: Record<string, unknown>) => {
      const hit = list.filter((r) => match(r, w));
      hit.forEach((r) => Object.assign(r, set));
      return { affected: hit.length };
    },
    create: (x: Record<string, unknown>) => ({ id: `t${list.length + 1}`, usedAt: null, ...x }),
    save: async (x: Record<string, unknown>) => (list.push(x), x),
  });
  const repos = new Map<unknown, ReturnType<typeof repo>>([
    [User, repo(rows.users)],
    [DepositAccount, repo(rows.deposit)],
    [PayoutAccount, repo(rows.payout)],
    [Withdrawal, repo(rows.withdrawals)],
    [AuthToken, repo(rows.tokens)],
  ]);
  const data = { getRepository: (e: unknown) => repos.get(e)!, transaction: async (fn: (m: unknown) => Promise<void>) => fn({ getRepository: (e: unknown) => repos.get(e)! }) };
  const mail = { send: vi.fn(async () => {}) };
  const notifications = { notify: vi.fn(async () => null) };
  const svc = new KlyroWalletChangeService(data as never, mail as never, notifications as never);
  const codeFromMail = () => /(\d{6})/.exec((mail.send.mock.calls.at(-1) as unknown as [string, string] | undefined)?.[1] ?? '')?.[1] ?? '';
  return { rows, svc, mail, notifications, codeFromMail };
}

describe('changing the linked Klyro wallet', () => {
  beforeEach(() => vi.mocked(klyroAccount).mockResolvedValue({ address: null, isKlyro: true, canReceiveUsdc: true }));
  afterEach(() => vi.clearAllMocks());

  it('emails a code, then moves the link and drops the old payout details', async () => {
    const w = world();
    const r = await w.svc.start(U, NEW);
    expect(r).toMatchObject({ sent: true, to: 'k•••@example.com' });
    const code = w.codeFromMail();
    expect(code).toMatch(/^\d{6}$/);
    expect(w.rows.tokens[0]).toMatchObject({ kind: 'klyro_relink', tokenHash: sha256Hex(`${U}:${code}`), data: { address: NEW, from: OLD } });
    expect(await w.svc.confirm(U, code)).toEqual({ address: NEW });
    expect(w.rows.deposit[0].address).toBe(NEW);
    expect(w.rows.payout[0].removedAt).toBeInstanceOf(Date);
    expect(w.notifications.notify).toHaveBeenCalledOnce();
  });

  it('accepts a code once', async () => {
    const w = world();
    await w.svc.start(U, NEW);
    const code = w.codeFromMail();
    await w.svc.confirm(U, code);
    await expect(w.svc.confirm(U, code)).rejects.toMatchObject({ code: 'invalid_code' });
  });

  it('refuses a wrong code and a code issued to someone else', async () => {
    const w = world();
    await w.svc.start(U, NEW);
    const code = w.codeFromMail();
    await expect(w.svc.confirm(U, code === '000000' ? '111111' : '000000')).rejects.toMatchObject({ code: 'invalid_code' });
    await expect(w.svc.confirm('someone-else', code)).rejects.toMatchObject({ code: 'invalid_code' });
    expect(w.rows.deposit[0].address).toBe(OLD);
  });

  it('refuses a wallet Klyro does not know', async () => {
    vi.mocked(klyroAccount).mockResolvedValue({ address: null, isKlyro: false, canReceiveUsdc: null });
    const w = world();
    await expect(w.svc.start(U, NEW)).rejects.toMatchObject({ code: 'not_klyro' });
    expect(w.mail.send).not.toHaveBeenCalled();
  });

  it('refuses a wallet linked to another account', async () => {
    const w = world();
    w.rows.deposit.push({ userId: 'u2', provider: 'klyro', address: NEW });
    await expect(w.svc.start(U, NEW)).rejects.toMatchObject({ code: 'wallet_taken' });
  });

  it('waits while a withdrawal is on its way', async () => {
    const w = world();
    await w.svc.start(U, NEW);
    w.rows.withdrawals.push({ userId: U, status: 'sending' });
    await expect(w.svc.confirm(U, w.codeFromMail())).rejects.toMatchObject({ code: 'withdrawal_in_flight' });
    expect(w.rows.deposit[0].address).toBe(OLD);
  });

  it('needs a confirmed email and an existing link', async () => {
    const w = world();
    w.rows.users[0].emailVerifiedAt = null;
    await expect(w.svc.start(U, NEW)).rejects.toMatchObject({ code: 'email_unverified' });
    const v = world();
    v.rows.deposit.length = 0;
    await expect(v.svc.start(U, NEW)).rejects.toMatchObject({ code: 'no_wallet' });
  });
});
