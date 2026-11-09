import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entities.js';
import { LinqService } from './linq.service.js';
import { AdminCreditRequestsController, CreditsController } from './credits.controller.js';
import { AdminWithdrawalsController, WithdrawalsController } from './withdrawals.controller.js';
import { WithdrawalsService } from './withdrawals.service.js';
import { DepositsController } from './deposits.controller.js';
import { DepositsService } from './deposits.service.js';
import { RubiesService } from './rubies.service.js';
import { CreditRequestsService } from './credit-requests.service.js';
import { CreditsService } from './credits.service.js';
import { PaystackService } from './paystack.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([User])],
  controllers: [CreditsController, AdminCreditRequestsController, WithdrawalsController, AdminWithdrawalsController, DepositsController],
  providers: [CreditsService, PaystackService, CreditRequestsService, WithdrawalsService, DepositsService, RubiesService, LinqService],
  exports: [CreditsService, PaystackService, WithdrawalsService],
})
export class CreditsModule {}
