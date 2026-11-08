import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsNumber, IsOptional, IsString, IsUUID, Length, Max, Min } from 'class-validator';
import { CurrentUser, type AuthUser } from '../../common/auth.js';
import { SignatureDto } from '../challenges/dto/challenge.dto.js';
import { PaymentsService } from './payments.service.js';

class SponsorDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  amount: number;

  @IsOptional()
  @IsString()
  org?: string;
}

class SendDto {
  @IsString()
  @Length(32, 56)
  to: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(1_000_000)
  amount: number;
}

class SendConfirmDto extends SignatureDto {
  @IsUUID()
  sendId: string;

  @IsString()
  @Length(32, 56)
  to: string;
}

@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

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

  // Each confirmation reads the transaction from Solana.
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  @Post('claims/:challengeId/confirm')
  confirmClaim(@CurrentUser() user: AuthUser, @Param('challengeId') id: string, @Body() dto: SignatureDto) {
    return this.payments.confirmClaim(user.id, id, dto.signature);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('sponsor/:challengeId')
  sponsor(@CurrentUser() user: AuthUser, @Param('challengeId') id: string, @Body() dto: SponsorDto) {
    return this.payments.sponsor(user.id, id, dto.amount, dto.org);
  }

  @Throttle({ default: { limit: 30, ttl: 600_000 } })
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

  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  @Post('sponsorships/:id/reclaim/confirm')
  confirmReclaim(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SignatureDto) {
    return this.payments.confirmReclaim(user.id, id, dto.signature);
  }

  // ---------- sending USDC to another wallet ----------

  @Throttle({ default: { limit: 10, ttl: 3600_000 } })
  @Post('send')
  @HttpCode(200)
  send(@CurrentUser() user: AuthUser, @Body() dto: SendDto) {
    return this.payments.sendUsdc(user.id, dto.to, dto.amount);
  }

  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  @Post('send/confirm')
  @HttpCode(200)
  confirmSend(@CurrentUser() user: AuthUser, @Body() dto: SendConfirmDto) {
    return this.payments.confirmSend(user.id, dto.sendId, dto.to, dto.signature);
  }
}
