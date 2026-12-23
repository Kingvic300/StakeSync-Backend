import { Module } from '@nestjs/common';
import { PactEmailsService } from './pact-emails.service.js';
import { PactJobsService } from './pact-jobs.service.js';
import { PactLinksService } from './pact-links.service.js';
import { PactTokens } from './pact-tokens.js';
import { PactLinksController, PactsController } from './pacts.controller.js';
import { PactsAdminController } from './pacts-admin.controller.js';
import { PactsService } from './pacts.service.js';

/** Goal Pact: write down a goal, get check-in emails, and let up to two people keep you to it. */
@Module({
  controllers: [PactsController, PactLinksController, PactsAdminController],
  providers: [PactsService, PactLinksService, PactJobsService, PactEmailsService, PactTokens],
  exports: [PactsService],
})
export class PactsModule {}
