import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, type RawBodyRequest } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import type { Request } from 'express';
import { Admin, CurrentUser, Public, type AuthUser } from '../../common/auth.js';
import { CreditRequestsService, REQUEST_AMOUNTS } from './credit-requests.service.js';
import { MAX_PURCHASE, MIN_PURCHASE, PaystackService } from './paystack.service.js';

class PurchaseDto {
  @IsInt()
  @Min(MIN_PURCHASE)
  @Max(MAX_PURCHASE)
  credits: number;
}

class CreditRequestDto {
  @IsIn(REQUEST_AMOUNTS as unknown as number[], { message: `Ask for ${REQUEST_AMOUNTS.join(', ')} credits.` })
  amount: number;

  @IsString()
  @Length(10, 280, { message: 'Tell us in a sentence what the credits are for (up to 280 characters).' })
  reason: string;
}

class DecideCreditRequestDto {
  @IsBoolean()
  approve: boolean;

  /** Grant less than asked. Leave out to grant the full amount. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  amount?: number;

  @IsString()
  @Length(3, 280, { message: 'Add a short note. The person sees it, and it goes in the audit log.' })
  note: string;
}

/** Buying credits by card (Paystack), and asking for more while buying isn't open. */
@Controller('credits')
export class CreditsController {
  constructor(
    private readonly paystack: PaystackService,
    private readonly requests: CreditRequestsService,
  ) {}

  @Get('requests')
  myRequests(@CurrentUser() user: AuthUser) {
    return this.requests.mine(user.id);
  }

  // The 3-a-month rule is the real limit; this only stops hammering.
  @Throttle({ default: { limit: 10, ttl: 3600_000 } })
  @Post('requests')
  request(@CurrentUser() user: AuthUser, @Body() dto: CreditRequestDto) {
    return this.requests.create(user.id, dto.amount, dto.reason);
  }

  @Public()
  @Get('purchase')
  info() {
    return this.paystack.info();
  }

  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('purchase')
  start(@CurrentUser() user: AuthUser, @Body() dto: PurchaseDto) {
    return this.paystack.start(user.id, dto.credits);
  }

  /** The app calls this when Paystack sends the person back. */
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  @Post('purchase/:reference/verify')
  @HttpCode(200)
  verify(@CurrentUser() user: AuthUser, @Param('reference') reference: string) {
    return this.paystack.settle(reference, user.id);
  }

  @Public()
  @Post('paystack/webhook')
  @HttpCode(200)
  webhook(@Req() req: RawBodyRequest<Request>, @Headers('x-paystack-signature') signature?: string) {
    return this.paystack.webhook(req.rawBody, signature);
  }
}

/** The admin queue of credit requests. */
@Controller('admin/credit-requests')
export class AdminCreditRequestsController {
  constructor(private readonly requests: CreditRequestsService) {}

  @Admin()
  @Get()
  list(@Query('status') status?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const s = status === 'approved' || status === 'declined' || status === 'all' ? status : 'pending';
    return this.requests.list(s, { cursor, limit });
  }

  @Admin('grant_credits')
  @Post(':id')
  @HttpCode(204)
  decide(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecideCreditRequestDto) {
    return this.requests.decide(user.id, id, dto.approve, dto.note, dto.amount);
  }
}
