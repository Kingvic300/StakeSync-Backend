import { Module } from '@nestjs/common';
import { CreditsModule } from '../credits/credits.module.js';
import { ChallengesController } from './challenges.controller.js';
import { ChallengesService } from './challenges.service.js';
import { LifecycleService } from './lifecycle.service.js';
import { ParticipationService } from './participation.service.js';

@Module({
  imports: [CreditsModule],
  controllers: [ChallengesController],
  providers: [ChallengesService, ParticipationService, LifecycleService],
  exports: [ChallengesService, ParticipationService, LifecycleService],
})
export class ChallengesModule {}
