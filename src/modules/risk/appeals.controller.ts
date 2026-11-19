import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { IsBoolean, IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { Admin, CurrentUser, type AuthUser } from '../../common/auth.js';
import { AccountFlagsService } from './account-flags.service.js';
import type { AppealStatus } from './entities/risk.entities.js';

class AppealDto {
  @IsString()
  @Length(20, 2000, { message: 'Tell us what happened in at least a sentence or two (20 characters or more).' })
  message: string;
}

class AppealQueryDto {
  @IsOptional()
  @IsIn(['pending', 'approved', 'denied'])
  status?: AppealStatus;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  cursor?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4)
  limit?: string;
}

class AppealDecisionDto {
  @IsBoolean()
  approve: boolean;

  @IsString()
  @Length(3, 1000, { message: 'Add a short note. The member sees it, and it goes in the audit log.' })
  reason: string;
}

@Controller()
export class AppealsController {
  constructor(private readonly flags: AccountFlagsService) {}

  /** Whether the signed-in account is flagged, why, and its appeal. */
  @Get('me/standing')
  standing(@CurrentUser() user: AuthUser) {
    return this.flags.standing(user.id);
  }

  @Post('me/appeals')
  appeal(@CurrentUser() user: AuthUser, @Body() dto: AppealDto) {
    return this.flags.appeal(user.id, dto.message);
  }

  @Admin('restrict_accounts')
  @Get('admin/appeals')
  list(@Query() q: AppealQueryDto) {
    return this.flags.list(q.status, { cursor: q.cursor, limit: q.limit });
  }

  @Admin('restrict_accounts')
  @Post('admin/appeals/:id/decide')
  decide(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AppealDecisionDto) {
    return this.flags.decide(user.id, id, dto.approve, dto.reason);
  }
}
