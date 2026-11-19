import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { PERMISSIONS, type AdminRole, type Permission } from '../../common/auth.js';
import { AppError, conflict, forbidden, notFound } from '../../common/errors.js';
import { AuditService } from '../../core/audit.service.js';
import { SettingsService, type PenaltyStructure } from '../../core/settings.service.js';
import { Session } from '../auth/entities/auth.entities.js';
import { DisputesService } from '../disputes/disputes.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { RiskFlag } from '../risk/entities/risk.entities.js';
import { User } from '../users/entities/user.entities.js';
import { Approval, type ApprovalAction } from './entities/admin.entities.js';
import { keysetPage } from '../../common/cursor.js';

const LABEL: Record<ApprovalAction, string> = {
  confirm_dispute_failure: 'Confirm failure',
  restrict_account: 'Restrict account',
  suspend_account: 'Suspend account',
  change_penalty_structures: 'Change penalty structure',
};

/**
 * The permission the second approver must hold: the same one needed to take the action directly.
 * A view-only or support role can't approve a suspension or a penalty change (audit H1).
 */
export const APPROVAL_PERMISSION: Record<ApprovalAction, Permission> = {
  confirm_dispute_failure: 'decide_disputes',
  restrict_account: 'restrict_accounts',
  suspend_account: 'restrict_accounts',
  change_penalty_structures: 'manage_settings',
};

export const canApprove = (action: ApprovalAction, role: AdminRole | undefined) =>
  Boolean(role && (PERMISSIONS[APPROVAL_PERMISSION[action]] as readonly AdminRole[]).includes(role));

/** Four-eyes rule: high-impact admin actions wait for a second admin (admin app, PRD §29). */
@Injectable()
export class ApprovalsService {
  constructor(
    @InjectRepository(Approval) private readonly approvals: Repository<Approval>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(RiskFlag) private readonly flags: Repository<RiskFlag>,
    @InjectRepository(Session) private readonly sessions: Repository<Session>,
    private readonly disputes: DisputesService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  async request(adminId: string, action: ApprovalAction, target: string, payload: Record<string, unknown>, reason: string) {
    const dupe = await this.approvals.findOneBy({ action, target, status: 'pending' });
    if (dupe) throw conflict('already_requested', 'This is already waiting for a second approval.');
    const a = await this.approvals.save(this.approvals.create({ action, target, payload, reason, requestedById: adminId }));
    await this.audit.log(adminId, `Requested approval: ${LABEL[action]}`, target, reason);
    return { status: 'pending_approval' as const, approvalId: a.id };
  }

  async pending(role?: AdminRole, opts: { cursor?: string; limit?: unknown } = {}) {
    const { rows, next } = await keysetPage(this.approvals.createQueryBuilder('a').where("a.status = 'pending'"), { key: 'a.created_at', id: 'a.id', ...opts });
    const users = rows.length ? await this.users.findBy({ id: In(rows.map((r) => r.requestedById)) }) : [];
    const items = rows.map((r) => ({
      id: r.id,
      action: LABEL[r.action],
      target: r.target,
      reason: r.reason,
      requestedBy: users.find((u) => u.id === r.requestedById)?.name ?? 'Unknown',
      requestedById: r.requestedById,
      /** Whether the admin asking may be the second approver (their own requests aside). */
      canApprove: canApprove(r.action, role),
      at: r.createdAt.toISOString(),
    }));
    return { items, next };
  }

  async decide(adminId: string, role: AdminRole | undefined, id: string, approve: boolean) {
    const a = await this.approvals.findOneBy({ id, status: 'pending' });
    if (!a) throw notFound('approval');
    if (a.requestedById === adminId) throw new AppError('same_admin', 'A different admin has to approve this. That’s the point of the four-eyes rule.', HttpStatus.FORBIDDEN);
    if (!canApprove(a.action, role)) throw forbidden("Your admin role can't approve this. It needs someone who could take the action themselves.");
    // Conditional, so two admins deciding at once can't both run the action.
    const res = await this.approvals.update({ id, status: 'pending' }, { status: approve ? 'approved' : 'declined', decidedById: adminId, decidedAt: new Date() });
    if (!res.affected) throw conflict('already_decided', 'Another admin decided this just now.');
    const requester = await this.users.findOneBy({ id: a.requestedById });
    await this.audit.log(adminId, `${approve ? 'Approved' : 'Declined'}: ${LABEL[a.action]}`, a.target, `Second approver for request by ${requester?.name ?? 'unknown'}`);
    if (approve) await this.execute(a, adminId);
    return { status: approve ? 'approved' : 'declined' };
  }

  private async execute(a: Approval, approverId: string) {
    const p = a.payload;
    switch (a.action) {
      case 'confirm_dispute_failure':
        await this.disputes.decide(a.requestedById, p.disputeId as string, false, a.reason);
        break;
      case 'restrict_account':
      case 'suspend_account': {
        const status = a.action === 'restrict_account' ? 'restricted' : 'suspended';
        await this.users.update({ id: p.userId as string }, { status, statusReason: a.reason });
        await this.flags.update({ userId: p.userId as string, status: In(['open', 'watching']) }, { status: 'restricted', decidedById: approverId, decisionReason: a.reason });
        if (status === 'suspended') await this.sessions.update({ userId: p.userId as string, revokedAt: IsNull() }, { revokedAt: new Date() });
        await this.notifications.notify(p.userId as string, {
          kind: 'problem',
          title: status === 'restricted' ? 'Your account is under review' : 'Your account is suspended',
          body:
            status === 'restricted'
              ? "While we review some activity, you can't join new challenges or post in chat. Your stakes and payouts are unaffected. Reply to our email if you think this is a mistake."
              : 'Email stakesync2@gmail.com to understand what happens next. Money in active challenges stays safe in escrow and is paid out under the rules.',
          href: '/profile',
          email: true,
        });
        break;
      }
      case 'change_penalty_structures':
        await this.settings.set('penalty_structures', p.structures as PenaltyStructure[], approverId);
        break;
    }
  }
}
