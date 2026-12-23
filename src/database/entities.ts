import { ErrorGroup, ServerLog } from '../core/logs/log.entities.js';
import { AuditEntry, Approval } from '../modules/admin/entities/admin.entities.js';
import { StellarPayout } from '../modules/payouts/payout.entities.js';
import { AuthToken, Session } from '../modules/auth/entities/auth.entities.js';
import { Challenge, ChallengeRule, Participant } from '../modules/challenges/entities/challenge.entities.js';
import { ChatMute, FeedItem, Message, MessageHide, Reaction, Report } from '../modules/community/entities/community.entities.js';
import { Dispute } from '../modules/disputes/entities/dispute.entity.js';
import { Notification, PushSubscription } from '../modules/notifications/entities/notification.entities.js';
import { Announcement, OrgMember, OrgThread, OrgThreadMessage, Organization } from '../modules/organizations/entities/organization.entities.js';
import {
  ChainEvent,
  CreditEntry,
  CreditRequest,
  Deposit,
  DepositAccount,
  LedgerEntry,
  PayoutAccount,
  PendingTopup,
  KlyroIntent,
  Purchase,
  RefundCase,
  Setting,
  SponsorContribution,
  Withdrawal,
} from '../modules/payments/entities/payment.entities.js';
import { Achievement, ReputationRecord } from '../modules/reputation/entities/reputation.entities.js';
import { BlockedIp } from '../core/security/blocked-ip.entity.js';
import { Appeal, RiskFlag, RiskSignal } from '../modules/risk/entities/risk.entities.js';
import { ConnectedAccount, User, Wallet } from '../modules/users/entities/user.entities.js';
import { IntegrationRequest } from '../modules/verification/entities/integration-request.entity.js';
import { ReadingBook, ReadingBookChunk, ReadingProgress, ReadingQuiz } from '../modules/reading/reading.entities.js';
import { ProofSubmission, ProviderIncident, Verification } from '../modules/verification/entities/verification.entities.js';
import { Pact, PactCheckIn, PactEmail, PactInviteBlock, PactPartner, PactReaction } from '../modules/pacts/entities/pact.entities.js';
import { JoinRequest } from '../modules/requests/join-request.entity.js';

export const ENTITIES = [
  JoinRequest,
  User,
  ConnectedAccount,
  Wallet,
  Session,
  AuthToken,
  Organization,
  OrgMember,
  Announcement,
  OrgThread,
  OrgThreadMessage,
  Challenge,
  ChallengeRule,
  Participant,
  Verification,
  ProofSubmission,
  ProviderIncident,
  LedgerEntry,
  CreditEntry,
  CreditRequest,
  Purchase,
  PayoutAccount,
  Withdrawal,
  Deposit,
  PendingTopup,
  KlyroIntent,
  StellarPayout,
  RefundCase,
  DepositAccount,
  SponsorContribution,
  ChainEvent,
  Setting,
  Message,
  Reaction,
  Report,
  FeedItem,
  ChatMute,
  MessageHide,
  Dispute,
  Notification,
  PushSubscription,
  Achievement,
  ReputationRecord,
  RiskSignal,
  RiskFlag,
  Appeal,
  BlockedIp,
  AuditEntry,
  Approval,
  ServerLog,
  ErrorGroup,
  IntegrationRequest,
  ReadingBook,
  ReadingBookChunk,
  ReadingProgress,
  ReadingQuiz,
  Pact,
  PactPartner,
  PactCheckIn,
  PactReaction,
  PactEmail,
  PactInviteBlock,
];
