import { PayoutsModule } from '../payouts/payouts.module.js';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entities.js';
import { AdminCreditRequestsController, CreditsController } from './credits.controller.js';
import { AdminRefundCasesController, AdminWithdrawalsController, WithdrawalsController } from './withdrawals.controller.js';
import { FxService } from './fx.service.js';
import { RefundCasesService } from './refund-cases.service.js';
import { WithdrawalsService } from './withdrawals.service.js';
import { DepositsController } from './deposits.controller.js';
import { DepositsService } from './deposits.service.js';
import { KlyroWalletChangeService } from './klyro-wallet-change.service.js';
import { RubiesService } from './rubies.service.js';
import { CreditRequestsService } from './credit-requests.service.js';
import { CreditsService } from './credits.service.js';
import { PaystackService } from './paystack.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([User]), PayoutsModule],
  controllers: [CreditsController, AdminCreditRequestsController, WithdrawalsController, AdminWithdrawalsController, AdminRefundCasesController, DepositsController],
  providers: [CreditsService, PaystackService, CreditRequestsService, WithdrawalsService, DepositsService, KlyroWalletChangeService, RubiesService, FxService, RefundCasesService],
  exports: [CreditsService, PaystackService, WithdrawalsService, RefundCasesService],
})
export class CreditsModule {}
