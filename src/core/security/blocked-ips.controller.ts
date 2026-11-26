import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { IsInt, IsIP, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { Admin, CurrentUser, type AuthUser } from '../../common/auth.js';
import { IpBlocklistService } from './ip-blocklist.service.js';

class BlockDto {
  @IsIP()
  ip: string;

  @IsString()
  @Length(3, 300, { message: 'Add a short reason. It goes in the audit log.' })
  reason: string;

  /** Leave out to block for good. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  days?: number;
}

class ReasonDto {
  @IsString()
  @Length(3, 300, { message: 'Add a short reason. It goes in the audit log.' })
  reason: string;
}

@Controller('admin/blocked-ips')
export class BlockedIpsController {
  constructor(private readonly blocklist: IpBlocklistService) {}

  @Admin('view_logs')
  @Get()
  list(@Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    return this.blocklist.list({ cursor, limit });
  }

  @Admin('restrict_accounts')
  @Post()
  @HttpCode(204)
  block(@CurrentUser() user: AuthUser, @Body() dto: BlockDto) {
    return this.blocklist.block(user.id, dto.ip, dto.reason, dto.days);
  }

  /** Body carries the reason (audit log); the address is in the path. */
  @Admin('restrict_accounts')
  @Delete(':ip')
  @HttpCode(204)
  unblock(@CurrentUser() user: AuthUser, @Param('ip') ip: string, @Body() dto: ReasonDto) {
    return this.blocklist.unblock(user.id, ip, dto.reason);
  }

  /** Blocks for good and refuses any unblock until a super admin unlocks it. */
  @Admin('restrict_accounts')
  @Post(':ip/lock')
  @HttpCode(204)
  lock(@CurrentUser() user: AuthUser, @Param('ip') ip: string, @Body() dto: ReasonDto) {
    return this.blocklist.lock(user.id, ip, dto.reason);
  }

  @Admin('unlock_ips')
  @Post(':ip/unlock')
  @HttpCode(204)
  unlock(@CurrentUser() user: AuthUser, @Param('ip') ip: string, @Body() dto: ReasonDto) {
    return this.blocklist.unlock(user.id, ip, dto.reason);
  }
}
