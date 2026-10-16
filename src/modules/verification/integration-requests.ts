import { Body, Controller, HttpCode, Injectable, Post } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { Repository } from 'typeorm';
import { CurrentUser, type AuthUser } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { IntegrationRequest } from './entities/integration-request.entity.js';

/** "Strava", " strava " and "STRAVA!" are the same app. */
export const requestKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);

class RequestDto {
  @IsString()
  @Length(2, 40)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

@Injectable()
export class IntegrationRequestsService {
  constructor(@InjectRepository(IntegrationRequest) private readonly requests: Repository<IntegrationRequest>) {}

  /** Asking twice for the same app just updates the note, so each person counts once. */
  async request(userId: string, name: string, note = '') {
    const key = requestKey(name);
    if (key.length < 2) throw new AppError('invalid_name', 'Type the app’s name, like “Strava”.');
    await this.requests.upsert({ userId, key, name: name.trim().slice(0, 40), note: note.trim().slice(0, 300) }, ['userId', 'key']);
    const people = await this.requests.countBy({ key });
    return { name: name.trim(), people };
  }

  /** Most wanted first, for the admin console. */
  async top(limit = 100) {
    const rows = await this.requests
      .createQueryBuilder('r')
      .select('r.key', 'key')
      .addSelect('MODE() WITHIN GROUP (ORDER BY r.name)', 'name')
      .addSelect('COUNT(*)::int', 'people')
      .addSelect('MAX(r.created_at)', 'latest')
      .addSelect(`(ARRAY_REMOVE(ARRAY_AGG(NULLIF(r.note, '') ORDER BY r.created_at DESC), NULL))[1:3]`, 'notes')
      .groupBy('r.key')
      .orderBy('people', 'DESC')
      .addOrderBy('latest', 'DESC')
      .limit(limit)
      .getRawMany<{ key: string; name: string; people: number; latest: Date; notes: string[] | null }>();
    return rows.map((r) => ({ ...r, latest: new Date(r.latest).toISOString(), notes: r.notes ?? [] }));
  }
}

@Controller('integrations')
export class IntegrationRequestsController {
  constructor(private readonly svc: IntegrationRequestsService) {}

  /** Ask for an app we don't check yet. */
  @Throttle({ default: { limit: 20, ttl: 3600_000 } })
  @Post('requests')
  @HttpCode(200)
  request(@CurrentUser() user: AuthUser, @Body() dto: RequestDto) {
    return this.svc.request(user.id, dto.name, dto.note);
  }
}
