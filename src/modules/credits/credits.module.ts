import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entities.js';
import { CreditsController } from './credits.controller.js';
import { CreditsService } from './credits.service.js';
import { PaystackService } from './paystack.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([User])],
  controllers: [CreditsController],
  providers: [CreditsService, PaystackService],
  exports: [CreditsService, PaystackService],
})
export class CreditsModule {}
