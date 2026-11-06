import { Global, Module } from '@nestjs/common';
import { AccountFlagsService } from './account-flags.service.js';
import { AppealsController } from './appeals.controller.js';
import { RiskService } from './risk.service.js';

/** Risk endpoints live in the admin module, except appeals; the services are used across the app. */
@Global()
@Module({
  controllers: [AppealsController],
  providers: [RiskService, AccountFlagsService],
  exports: [RiskService, AccountFlagsService],
})
export class RiskModule {}
