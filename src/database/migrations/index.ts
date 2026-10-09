// Every migration, in order. Add new ones here after generating them (npm run migration:generate).
import { Init1791522257396 } from './1791522257396-Init.js';
import { SecurityAndLogs1791523199967 } from './1791523199967-SecurityAndLogs.js';

export const MIGRATIONS = [Init1791522257396, SecurityAndLogs1791523199967];
