import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsNumber, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';
import type { Request } from 'express';
import { CurrentUser, Public, type AuthUser } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { SignatureDto } from '../challenges/dto/challenge.dto.js';
import { CURRENCIES, type Currency } from './fx.service.js';
import { PaymentsService } from './payments.service.js';
import { PaystackService } from './paystack.service.js';

const CODES = Object.keys(CURRENCIES);

class SponsorDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  amount: number;

  @IsIn(['managed', 'external'])
  pay: 'managed' | 'external';

  @IsOptional()
  @IsString()
  org?: string;
}

class QuoteQuery {
  @IsIn(CODES)
  currency: Currency;

  @Matches(/^\d+(\.\d{1,2})?$/)
  amount: string;

  @IsIn(['in', 'out'])
  direction: 'in' | 'out';
}

class DepositDto {
  @IsIn(CODES)
  currency: Currency;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  amount: number;

  @IsIn(['bank', 'card'])
  method: 'bank' | 'card';
}

class ResolveDto {
  @Matches(/^\d{6,20}$/)
  accountNumber: string;

  @IsString()
  @Length(2, 12)
  bankCode: string;
}

class PayoutAccountDto extends ResolveDto {
  @IsString()
  @Length(2, 80)
  bankName: string;

  @IsIn(CODES)
  currency: Currency;
}

class WithdrawDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(100_000)
  amount: number;
}

@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly paystack: PaystackService,
  ) {}

  @Get('wallet')
  wallet(@CurrentUser() user: AuthUser) {
    return this.payments.summary(user.id);
  }

  @Get('history')
  history(@CurrentUser() user: AuthUser, @Query('before') before?: string) {
    return this.payments.history(user.id, before);
  }

  @Post('claims/:challengeId')
  claim(@CurrentUser() user: AuthUser, @Param('challengeId') id: string) {
    return this.payments.claim(user.id, id);
  }

  @Post('claims/:challengeId/confirm')
  confirmClaim(@CurrentUser() user: AuthUser, @Param('challengeId') id: string, @Body() dto: SignatureDto) {
    return this.payments.confirmClaim(user.id, id, dto.signature);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('sponsor/:challengeId')
  sponsor(@CurrentUser() user: AuthUser, @Param('challengeId') id: string, @Body() dto: SponsorDto) {
    return this.payments.sponsor(user.id, id, dto.amount, dto.pay, dto.org);
  }

  @Post('sponsorships/:id/confirm')
  confirmSponsor(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SignatureDto) {
    return this.payments.confirmSponsor(id, dto.signature, user.id);
  }

  @Get('sponsorships')
  sponsorships(@CurrentUser() user: AuthUser) {
    return this.payments.mySponsorships(user.id);
  }

  @Post('sponsorships/:id/reclaim')
  reclaim(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.reclaimSponsorship(user.id, id);
  }

  @Post('sponsorships/:id/reclaim/confirm')
  confirmReclaim(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SignatureDto) {
    return this.payments.confirmReclaim(user.id, id, dto.signature);
  }

  // ---------- local currency ----------

  @Public()
  @Get('currencies')
  currencies() {
    return this.payments.currencies();
  }

  @Public()
  @Get('quote')
  quote(@Query() q: QuoteQuery) {
    return this.payments.quote(q.currency, Number(q.amount), q.direction);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('deposits')
  deposit(@CurrentUser() user: AuthUser, @Body() dto: DepositDto) {
    return this.payments.startDeposit(user.id, dto.currency, dto.amount, dto.method);
  }

  @Get('deposits/:reference')
  depositStatus(@CurrentUser() user: AuthUser, @Param('reference') reference: string) {
    return this.payments.depositStatus(user.id, reference);
  }

  @Get('banks')
  banks(@Query('currency') currency: Currency = 'NGN') {
    if (!CODES.includes(currency)) throw new AppError('invalid_currency', 'Choose a supported currency.');
    return this.payments.banks(currency);
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('banks/resolve')
  @HttpCode(200)
  resolve(@Body() dto: ResolveDto) {
    return this.payments.resolveAccount(dto.accountNumber, dto.bankCode);
  }

  @Get('payout-account')
  payoutAccount(@CurrentUser() user: AuthUser) {
    return this.payments.payoutAccount(user.id);
  }

  @Throttle({ default: { limit: 5, ttl: 3600_000 } })
  @Put('payout-account')
  setPayoutAccount(@CurrentUser() user: AuthUser, @Body() dto: PayoutAccountDto) {
    return this.payments.setPayoutAccount(user.id, dto);
  }

  @Throttle({ default: { limit: 5, ttl: 3600_000 } })
  @Post('withdrawals')
  withdraw(@CurrentUser() user: AuthUser, @Body() dto: WithdrawDto) {
    return this.payments.withdraw(user.id, dto.amount);
  }

  @Get('withdrawals')
  withdrawals(@CurrentUser() user: AuthUser) {
    return this.payments.myWithdrawals(user.id);
  }

  /** Paystack webhook. Signature-checked against the raw body (PRD §30). */
  @Public()
  @Post('webhooks/paystack')
  @HttpCode(200)
  async webhook(@Req() req: RawBodyRequest<Request>, @Headers('x-paystack-signature') signature: string | undefined) {
    if (!this.paystack.verifyWebhook(req.rawBody, signature)) throw new AppError('invalid_signature', 'Invalid signature', 401);
    await this.payments.paystackEvent(req.body as { event: string; data: { reference?: string } });
    return { ok: true };
  }
}
