import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentUser, type AuthUser } from '../../common/auth.js';
import { JoinRequestsService } from './join-requests.service.js';

class RequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(280)
  message?: string;
}

class DecideDto {
  @IsBoolean()
  approve: boolean;
}

/** Asking to join private challenges and organizations, and the host's answer. */
@Controller()
export class JoinRequestsController {
  constructor(private readonly requests: JoinRequestsService) {}

  @Throttle({ default: { limit: 20, ttl: 3600_000 } })
  @Post('challenges/:id/requests')
  requestChallenge(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: RequestDto) {
    return this.requests.request('challenge', id, user.id, dto.message);
  }

  @Delete('challenges/:id/requests/mine')
  @HttpCode(204)
  cancelChallenge(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.requests.cancel('challenge', id, user.id);
  }

  @Get('challenges/:id/requests')
  challengeRequests(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.requests.pending('challenge', id, user.id);
  }

  @Throttle({ default: { limit: 20, ttl: 3600_000 } })
  @Post('orgs/:slug/requests')
  requestOrg(@CurrentUser() user: AuthUser, @Param('slug') slug: string, @Body() dto: RequestDto) {
    return this.requests.request('org', slug, user.id, dto.message);
  }

  @Delete('orgs/:slug/requests/mine')
  @HttpCode(204)
  cancelOrg(@CurrentUser() user: AuthUser, @Param('slug') slug: string) {
    return this.requests.cancel('org', slug, user.id);
  }

  @Get('orgs/:slug/requests')
  orgRequests(@CurrentUser() user: AuthUser, @Param('slug') slug: string) {
    return this.requests.pending('org', slug, user.id);
  }

  @Post('requests/:id/decide')
  decide(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecideDto) {
    return this.requests.decide(id, user.id, dto.approve);
  }
}
