import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Challenge, Participant } from '../challenges/entities/challenge.entities.js';
import { CreditsModule } from '../credits/credits.module.js';
import { AssistantController } from './assistant.controller.js';
import { AssistantService } from './assistant.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([Challenge, Participant]), CreditsModule],
  controllers: [AssistantController],
  providers: [AssistantService],
})
export class AssistantModule {}
