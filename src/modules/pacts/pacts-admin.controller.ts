import { Controller, Get, Query } from '@nestjs/common';
import { Admin } from '../../common/auth.js';
import type { PactStatus } from './entities/pact.entities.js';
import { PactsService } from './pacts.service.js';

const STATUSES: PactStatus[] = ['active', 'paused', 'completed', 'ended', 'cancelled'];

/** Read only. Goals are private, so only the roles that read private chats see them. */
@Controller('admin/pacts')
export class PactsAdminController {
  constructor(private readonly pacts: PactsService) {}

  @Admin('moderate_reports')
  @Get()
  list(@Query('status') status?: string, @Query('q') q?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    return this.pacts.adminList({ status: STATUSES.find((s) => s === status), q: typeof q === 'string' ? q.slice(0, 80) : undefined, cursor, limit });
  }

  @Admin('moderate_reports')
  @Get('counts')
  counts() {
    return this.pacts.adminCounts();
  }
}
