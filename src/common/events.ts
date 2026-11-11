// Domain events. Modules publish facts; others react (notifications, reputation, risk, feed)
// without importing each other.

export const Events = {
  UserSignedUp: 'user.signed_up',
  /** A signed-in member sent something the app never sends (protected fields, forged payments, attacks). */
  AccountTampering: 'account.tampering',
  AccountLinked: 'account.linked',
  /** Fresh tokens for an account that was already linked (signing in with it again) */
  AccountRefreshed: 'account.refreshed',
  WalletLinked: 'wallet.linked',
  ChallengeCreated: 'challenge.created',
  ChallengeStarted: 'challenge.started',
  ChallengeCancelled: 'challenge.cancelled',
  ChallengeFinalized: 'challenge.finalized',
  /** Someone left a 1-on-1: it settles at once and the other person wins. */
  DuelForfeited: 'challenge.duel_forfeited',
  ParticipantJoined: 'participant.joined',
  ParticipantSettled: 'participant.settled',
  PeriodDecided: 'verification.period_decided',
  ProofSubmitted: 'verification.proof_submitted',
  DisputeOpened: 'dispute.opened',
  DisputeUpdated: 'dispute.updated',
  Claimed: 'payments.claimed',
  Sponsored: 'payments.sponsored',
  MessagePosted: 'community.message_posted',
  Reported: 'community.reported',
  /** A stake took someone's credits below LOW_CREDITS */
  CreditsLow: 'credits.low',
} as const;

export interface CreditsLowEvent {
  userId: string;
  /** What's left, in 6-decimal units */
  balance: bigint;
}

export interface PeriodDecidedEvent {
  verificationId: string;
  participantId: string;
  challengeId: string;
  userId: string;
  period: number;
  state: 'verified' | 'failed' | 'excused';
}

export interface ParticipantEvent {
  participantId: string;
  challengeId: string;
  userId: string;
}

export interface ChallengeEvent {
  challengeId: string;
}

export interface UserEvent {
  userId: string;
  ip?: string;
  device?: string;
}

export interface LinkedEvent {
  userId: string;
  provider: string;
  externalId: string;
  externalCreatedAt?: Date | null;
}

export interface AccountRefreshedEvent {
  userId: string;
  provider: string;
}

export interface WalletLinkedEvent {
  userId: string;
  address: string;
  kind: 'external' | 'embedded';
}

export interface ProofSubmittedEvent {
  proofId: string;
  userId: string;
  challengeId: string;
}

export interface DisputeEvent {
  disputeId: string;
  userId: string;
  challengeId: string;
}

export interface MoneyEvent {
  userId: string;
  challengeId?: string;
  amount: bigint;
  signature?: string;
}

export interface MessageEvent {
  messageId: string;
  challengeId: string;
  authorId: string;
  mentions: string[];
  replyToAuthorId?: string;
  /** The start of the message, for the notification ("Photo" when it's only a photo). */
  preview: string;
}

export interface ReportedEvent {
  reportId: string;
  subjectUserId: string;
}

export interface TamperingEvent {
  userId: string;
  /** The security event code, e.g. `unexpected_fields`. */
  event: string;
  /** What happened, in words the member reads: "a request tried to change your credit balance". */
  reason: string;
  requestId?: string | null;
}
