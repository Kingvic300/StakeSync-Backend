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
];
