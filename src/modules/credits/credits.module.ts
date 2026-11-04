import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entities.js';
import { AdminCreditRequestsController, CreditsController } from './credits.controller.js';
import { CreditRequestsService } from './credit-requests.service.js';
import { CreditsService } from './credits.service.js';
import { PaystackService } from './paystack.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([User])],
  controllers: [CreditsController, AdminCreditRequestsController],
  providers: [CreditsService, PaystackService, CreditRequestsService],
  exports: [CreditsService, PaystackService],
})
export class CreditsModule {}
