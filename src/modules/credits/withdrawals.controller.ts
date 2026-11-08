import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { Admin, CurrentUser, type AuthUser } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../../core/audit.service.js';
import { SettingsService } from '../../core/settings.service.js';
import type { PayoutCurrency, WithdrawalStatus } from '../payments/entities/payment.entities.js';
import { paystackTransfersEnabled } from './paystack.service.js';
import { WithdrawalsService } from './withdrawals.service.js';

class PayoutAccountDto {
  @IsIn(['NGN', 'USDC'])
  currency: PayoutCurrency;

  @ValidateIf((d: PayoutAccountDto) => d.currency === 'NGN')
  @IsString()
  @Length(3, 12)
  bankCode?: string;

  @ValidateIf((d: PayoutAccountDto) => d.currency === 'NGN')
  @IsString()
  @Length(2, 80)
  bankName?: string;

  @ValidateIf((d: PayoutAccountDto) => d.currency === 'NGN')
  @Matches(/^\d{10}$/, { message: 'Enter the 10-digit account number (NUBAN).' })
  accountNumber?: string;

  @ValidateIf((d: PayoutAccountDto) => d.currency === 'NGN')
  @IsString()
  @Length(3, 120, { message: 'Enter the name on the account.' })
  accountName?: string;

  @ValidateIf((d: PayoutAccountDto) => d.currency === 'USDC')
  @IsString()
  @Length(56, 56, { message: 'That isn’t a Stellar address. It starts with G and is 56 characters.' })
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(28, { message: 'A memo is at most 28 characters.' })
  memo?: string;
}

class WithdrawDto {
  @IsUUID()
  accountId: string;

  /** Credits to withdraw (1 credit = $1), up to 2 decimals. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(100_000)
  amount: number;
}

class PaidDto {
  @IsString()
  @Length(6, 100, { message: 'Paste the bank transfer reference or the Stellar transaction hash.' })
  reference: string;
}

class RejectDto {
  @IsString()
  @Length(3, 280, { message: 'Add a short note. The person sees it, and it goes in the audit log.' })
  note: string;
}

class RatesDto {
  /** Naira paid out per credit. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(1_000_000)
  ngnPerCreditSell: number;

  /** Naira a credit costs by bank transfer. Must be at least the payout rate. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(1_000_000)
  ngnPerCreditBuy?: number;

  @IsString()
  @Length(3, 1000, { message: 'Add a short reason. It goes in the audit log.' })
  reason: string;
}

class WithdrawalLimitsDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  minUsd?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  dailyMaxUsd?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  dualApprovalUsd?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(168)
  cooldownHours?: number;

  @IsString()
  @Length(3, 1000, { message: 'Add a short reason. It goes in the audit log.' })
  reason: string;
}

/** Members: payout details and withdrawals of bought credits. */
@Controller('withdrawals')
export class WithdrawalsController {
  constructor(private readonly withdrawals: WithdrawalsService) {}

  @Get()
  overview(@CurrentUser() user: AuthUser) {
    return this.withdrawals.overview(user.id);
  }

  @Throttle({ default: { limit: 10, ttl: 3600_000 } })
  @Post('accounts')
  addAccount(@CurrentUser() user: AuthUser, @Body() dto: PayoutAccountDto) {
    return this.withdrawals.addAccount(user.id, dto);
  }

  @Delete('accounts/:id')
  @HttpCode(204)
  removeAccount(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.withdrawals.removeAccount(user.id, id);
  }

  @Throttle({ default: { limit: 10, ttl: 3600_000 } })
  @Post()
  request(@CurrentUser() user: AuthUser, @Body() dto: WithdrawDto) {
    return this.withdrawals.request(user.id, dto.accountId, dto.amount);
  }

  @Post(':id/cancel')
  @HttpCode(204)
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.withdrawals.cancel(user.id, id);
  }
}

const STATUSES = ['open', 'all', 'requested', 'approved', 'sending', 'paid', 'rejected', 'cancelled'] as const;

/** The admin payout queue, plus the rate and limits it runs on. Money moves by hand outside the app. */
@Controller('admin/withdrawals')
export class AdminWithdrawalsController {
  constructor(
    private readonly withdrawals: WithdrawalsService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  @Admin('view_finance')
  @Get()
  list(@Query('status') status?: string) {
    const s = (STATUSES as readonly string[]).includes(status ?? '') ? (status as WithdrawalStatus | 'open' | 'all') : 'open';
    return this.withdrawals.list(s);
  }

  @Admin('view_finance')
  @Get('settings')
  async config() {
    return { rates: await this.settings.rates(), limits: await this.settings.withdrawalLimits(), paystackTransfers: paystackTransfersEnabled() };
  }

  @Admin('manage_payouts')
  @Put('settings/rates')
  @HttpCode(204)
  async setRates(@CurrentUser() user: AuthUser, @Body() dto: RatesDto) {
    const current = await this.settings.rates();
    const next = { ngnPerCreditSell: dto.ngnPerCreditSell, ngnPerCreditBuy: dto.ngnPerCreditBuy ?? current.ngnPerCreditBuy ?? null };
    // Paying out more than a credit costs would hand money to anyone who buys and withdraws.
    const envBuy = (process.env.PAYSTACK_CURRENCY || 'NGN').toUpperCase() === 'NGN' ? Number(process.env.CREDIT_PRICE || 0) : 0;
    const buy = next.ngnPerCreditBuy || envBuy;
    if (buy && next.ngnPerCreditSell > buy) {
      throw new AppError('invalid_rate', 'The payout rate can’t be higher than what a credit costs to buy.');
    }
    await this.settings.set('rates', next, user.id);
    await this.audit.log(user.id, 'Changed credit rates', 'Credit rates', dto.reason, next);
  }

  @Admin('manage_payouts')
  @Put('settings/limits')
  @HttpCode(204)
  async setLimits(@CurrentUser() user: AuthUser, @Body() dto: WithdrawalLimitsDto) {
    const { reason, ...changes } = dto;
    const next = { ...(await this.settings.withdrawalLimits()), ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) };
    await this.settings.set('withdrawal_limits', next, user.id);
    await this.audit.log(user.id, 'Changed withdrawal limits', 'Withdrawal limits', reason, next);
  }

  @Admin('manage_payouts')
  @Post(':id/approve')
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.withdrawals.approve(user.id, id);
  }

  /** Sends an approved naira withdrawal through Paystack Transfers (when switched on). */
  @Admin('manage_payouts')
  @Post(':id/send')
  send(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.withdrawals.send(user.id, id);
  }

  @Admin('manage_payouts')
  @Post(':id/paid')
  @HttpCode(204)
  paid(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PaidDto) {
    return this.withdrawals.markPaid(user.id, id, dto.reference);
  }

  @Admin('manage_payouts')
  @Post(':id/reject')
  @HttpCode(204)
  reject(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RejectDto) {
    return this.withdrawals.reject(user.id, id, dto.note);
  }
}
