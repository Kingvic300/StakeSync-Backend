import { Body, Controller, Get, Headers, HttpCode, Param, Post, Req, type RawBodyRequest } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsInt, Max, Min } from 'class-validator';
import type { Request } from 'express';
import { CurrentUser, Public, type AuthUser } from '../../common/auth.js';
import { MAX_PURCHASE, MIN_PURCHASE, PaystackService } from './paystack.service.js';

class PurchaseDto {
  @IsInt()
  @Min(MIN_PURCHASE)
  @Max(MAX_PURCHASE)
  credits: number;
}

/** Buying credits by card (Paystack). */
@Controller('credits')
export class CreditsController {
  constructor(private readonly paystack: PaystackService) {}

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
