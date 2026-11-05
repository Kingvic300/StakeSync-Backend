import { describe, expect, it, vi } from 'vitest';
import { ApprovalsService, canApprove } from './approvals.service.js';

describe('Four-eyes approvals (audit H1)', () => {
  it('needs the same permission as the action itself', () => {
    expect(canApprove('suspend_account', 'Risk analyst')).toBe(true);
    expect(canApprove('suspend_account', 'Finance (view only)')).toBe(false);
    expect(canApprove('suspend_account', 'Support')).toBe(false);
    expect(canApprove('change_penalty_structures', 'Moderator')).toBe(false);
    expect(canApprove('change_penalty_structures', 'Super admin')).toBe(true);
    expect(canApprove('confirm_dispute_failure', 'Moderator')).toBe(true);
    expect(canApprove('confirm_dispute_failure', 'Risk analyst')).toBe(false);
    expect(canApprove('restrict_account', undefined)).toBe(false);
  });

  function service(affected = 1) {
    const row = { id: 'a1', action: 'suspend_account', target: 'u', payload: { userId: 'u2' }, reason: 'r', requestedById: 'admin1', status: 'pending' };
    const approvals = { findOneBy: vi.fn().mockResolvedValue(row), update: vi.fn().mockResolvedValue({ affected }) };
    const users = { findOneBy: vi.fn().mockResolvedValue({ name: 'A' }), update: vi.fn() };
    const flags = { update: vi.fn() };
    const sessions = { update: vi.fn() };
    const notifications = { notify: vi.fn() };
    const audit = { log: vi.fn() };
    const s = new ApprovalsService(approvals as never, users as never, flags as never, sessions as never, {} as never, {} as never, notifications as never, audit as never);
    return { s, approvals, users };
  }

  it('refuses a view-only approver and leaves the account alone', async () => {
    const { s, approvals, users } = service();
    await expect(s.decide('admin2', 'Finance (view only)', 'a1', true)).rejects.toMatchObject({ response: { code: 'forbidden' } });
    expect(approvals.update).not.toHaveBeenCalled();
    expect(users.update).not.toHaveBeenCalled();
  });

  it('runs the action once when two admins approve at the same moment', async () => {
    const { s, users } = service(0); // the other approval already flipped the row
    await expect(s.decide('admin2', 'Super admin', 'a1', true)).rejects.toMatchObject({ response: { code: 'already_decided' } });
    expect(users.update).not.toHaveBeenCalled();
  });

  it('lets a permitted second admin approve', async () => {
    const { s, approvals, users } = service();
    await expect(s.decide('admin2', 'Risk analyst', 'a1', true)).resolves.toEqual({ status: 'approved' });
    expect(approvals.update).toHaveBeenCalledWith({ id: 'a1', status: 'pending' }, expect.objectContaining({ status: 'approved' }));
    expect(users.update).toHaveBeenCalledWith({ id: 'u2' }, expect.objectContaining({ status: 'suspended' }));
  });
});
