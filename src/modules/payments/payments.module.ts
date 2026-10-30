import { Module } from '@nestjs/common';
import { ChallengesModule } from '../challenges/challenges.module.js';
import { CreditsModule } from '../credits/credits.module.js';
import { ChainWorkerService } from './chain-worker.service.js';
import { IndexerService } from './indexer.service.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';

@Module({
  imports: [ChallengesModule, CreditsModule],
  controllers: [PaymentsController],
  providers: [PaymentsService, ChainWorkerService, IndexerService],
  exports: [PaymentsService, ChainWorkerService],
})
export class PaymentsModule {}
