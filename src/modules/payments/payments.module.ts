import { Module } from '@nestjs/common';
import { ChallengesModule } from '../challenges/challenges.module.js';
import { ChainWorkerService } from './chain-worker.service.js';
import { FxService } from './fx.service.js';
import { IndexerService } from './indexer.service.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';
import { PaystackService } from './paystack.service.js';

@Module({
  imports: [ChallengesModule],
  controllers: [PaymentsController],
  providers: [PaymentsService, ChainWorkerService, IndexerService, PaystackService, FxService],
  exports: [PaymentsService, ChainWorkerService],
})
export class PaymentsModule {}
