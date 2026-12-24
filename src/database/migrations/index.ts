// Every migration, in order. Add new ones here after generating them (npm run migration:generate).
import { Init1791522257396 } from './1791522257396-Init.js';
import { SecurityAndLogs1791523199967 } from './1791523199967-SecurityAndLogs.js';
import { FeesAndTerms1791546238189 } from './1791546238189-FeesAndTerms.js';
import { PlatformRevenue1791700000000 } from './1791700000000-PlatformRevenue.js';
import { OnrampMoneyHistory1791707480940 } from './1791707480940-OnrampMoneyHistory.js';
import { UserDataExport1791709955189 } from './1791709955189-UserDataExport.js';
import { IntegrationRequests1792170000000 } from './1792170000000-IntegrationRequests.js';
import { WelcomeCredits1792694264377 } from './1792694264377-WelcomeCredits.js';
import { OrgSponsorFee1792800000000 } from './1792800000000-OrgSponsorFee.js';
import { ReadingAndThemes1793000000000 } from './1793000000000-ReadingAndThemes.js';
import { ReadingBookChunks1793100000000 } from './1793100000000-ReadingBookChunks.js';
import { CreditRequestsAndLeaving1793200000000 } from './1793200000000-CreditRequestsAndLeaving.js';
import { ChatImages1793300000000 } from './1793300000000-ChatImages.js';
import { ChatToggle1793400000000 } from './1793400000000-ChatToggle.js';
import { ParticipantRepo1793500000000 } from './1793500000000-ParticipantRepo.js';
import { ChatJoinLines1793600000000 } from './1793600000000-ChatJoinLines.js';
import { JoinRequests1793700000000 } from './1793700000000-JoinRequests.js';
import { PerformanceIndexes1793800000000 } from './1793800000000-PerformanceIndexes.js';
import { MoneyIntegrity1793900000000 } from './1793900000000-MoneyIntegrity.js';
import { LoginLockouts1794000000000 } from './1794000000000-LoginLockouts.js';
import { Appeals1794100000000 } from './1794100000000-Appeals.js';
import { BlockedIps1794200000000 } from './1794200000000-BlockedIps.js';
import { CreditBucketsAndWithdrawals1794300000000 } from './1794300000000-CreditBucketsAndWithdrawals.js';
import { Deposits1794400000000 } from './1794400000000-Deposits.js';
import { PaystackAccountsAndTransfers1794500000000 } from './1794500000000-PaystackAccountsAndTransfers.js';
import { StellarAddresses1794600000000 } from './1794600000000-StellarAddresses.js';
import { StellarDeposits1794700000000 } from './1794700000000-StellarDeposits.js';
import { StellarPayouts1794800000000 } from './1794800000000-StellarPayouts.js';
import { DropLinq1794950000000 } from './1794950000000-DropLinq.js';
import { OrgMessages1795000000000 } from './1795000000000-OrgMessages.js';
import { PendingTopups1795100000000 } from './1795100000000-PendingTopups.js';
import { PaymentSafeguards1795200000000 } from './1795200000000-PaymentSafeguards.js';
import { LeaveAndFreezeFees1795300000000 } from './1795300000000-LeaveAndFreezeFees.js';
import { ReportThreads1795400000000 } from './1795400000000-ReportThreads.js';
import { FeedIndexes1795500000000 } from './1795500000000-FeedIndexes.js';
import { SocialHandles1795600000000 } from './1795600000000-SocialHandles.js';
import { BlockedIpLock1796200000000 } from './1796200000000-BlockedIpLock.js';
import { MessageHides1795700000000 } from './1795700000000-MessageHides.js';
import { DepositAddressLength1795800000000 } from './1795800000000-DepositAddressLength.js';
import { VeilIntents1795900000000 } from './1795900000000-VeilIntents.js';
import { KlyroRequestId1796300000000 } from './1796300000000-KlyroRequestId.js';
import { KlyroIntents1796400000000 } from './1796400000000-KlyroIntents.js';
import { VeilRowsToKlyro1796500000000 } from './1796500000000-VeilRowsToKlyro.js';
import { StellarPayouts1796100000000 } from './1796100000000-StellarPayouts.js';
import { NotificationRank1796000000000 } from './1796000000000-NotificationRank.js';
import { GoalPacts1796600000000 } from './1796600000000-GoalPacts.js';
import { PactGoalLength1796700000000 } from './1796700000000-PactGoalLength.js';

export const MIGRATIONS = [
  Init1791522257396,
  SecurityAndLogs1791523199967,
  FeesAndTerms1791546238189,
  PlatformRevenue1791700000000,
  OnrampMoneyHistory1791707480940,
  UserDataExport1791709955189,
  IntegrationRequests1792170000000,
  WelcomeCredits1792694264377,
  OrgSponsorFee1792800000000,
  ReadingAndThemes1793000000000,
  ReadingBookChunks1793100000000,
  CreditRequestsAndLeaving1793200000000,
  ChatImages1793300000000,
  ChatToggle1793400000000,
  ParticipantRepo1793500000000,
  ChatJoinLines1793600000000,
  JoinRequests1793700000000,
  PerformanceIndexes1793800000000,
  MoneyIntegrity1793900000000,
  LoginLockouts1794000000000,
  Appeals1794100000000,
  BlockedIps1794200000000,
  CreditBucketsAndWithdrawals1794300000000,
  Deposits1794400000000,
  PaystackAccountsAndTransfers1794500000000,
  StellarAddresses1794600000000,
  StellarDeposits1794700000000,
  StellarPayouts1794800000000,
  DropLinq1794950000000,
  OrgMessages1795000000000,
  PendingTopups1795100000000,
  PaymentSafeguards1795200000000,
  LeaveAndFreezeFees1795300000000,
  ReportThreads1795400000000,
  FeedIndexes1795500000000,
  SocialHandles1795600000000,
  MessageHides1795700000000,
  DepositAddressLength1795800000000,
  VeilIntents1795900000000,
  StellarPayouts1796100000000,
  NotificationRank1796000000000,
  BlockedIpLock1796200000000,
  KlyroRequestId1796300000000,
  KlyroIntents1796400000000,
  VeilRowsToKlyro1796500000000,
  GoalPacts1796600000000,
  PactGoalLength1796700000000,
];
