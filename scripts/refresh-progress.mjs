/**
 * Re-reads live progress now for count challenges, then runs the day and count checks the 5-minute cron
 * runs, for every live challenge and every provider (GitHub, LeetCode, Chess.com, ...).
 *
 * Runs against whatever DATABASE_URL points at, with the scheduled jobs off so this process can't
 * duplicate the deployed server's work:
 *
 *   npm run build && SCHEDULED_JOBS=false CHAIN_WORKERS=false node scripts/refresh-progress.mjs
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../dist/app.module.js';
import { VerificationService } from '../dist/modules/verification/verification.service.js';

const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
try {
  const verification = app.get(VerificationService);
  const progress = await verification.refreshProgressNow();
  console.log(`Refreshed progress: ${progress.participants} participants across ${progress.challenges} live count challenges.`);
  await verification.checkNow();
  console.log('Ran the day and count checks for every live challenge.');
} finally {
  await app.close();
}
