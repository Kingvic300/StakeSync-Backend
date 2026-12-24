import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsISO8601, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator';
import { CurrentUser, Public, type AuthUser } from '../../common/auth.js';
import { PACT_ANSWERS, PACT_REACTIONS, PACT_RHYTHMS, type PactAnswer, type PactReactionType, type PactRhythm } from './entities/pact.entities.js';
import { PactLinksService } from './pact-links.service.js';
import { MAX_PARTNERS, PactsService } from './pacts.service.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

class CreatePactDto {
  @IsString()
  @Length(1, 2000)
  goal: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsIn(PACT_RHYTHMS)
  rhythm: PactRhythm;

  /** YYYY-MM-DD, in `timezone`. */
  @Matches(DATE)
  @IsISO8601({ strict: true })
  deadline: string;

  @IsString()
  @MaxLength(64)
  timezone: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_PARTNERS)
  @IsEmail({}, { each: true })
  partners?: string[];
}

class UpdatePactDto {
  @IsOptional()
  @IsString()
  @Length(1, 2000)
  goal?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsIn(PACT_RHYTHMS)
  rhythm?: PactRhythm;

  @IsOptional()
  @Matches(DATE)
  @IsISO8601({ strict: true })
  deadline?: string;
}

class PreviewDto {
  @IsIn(PACT_RHYTHMS)
  rhythm: PactRhythm;

  @IsString()
  @MaxLength(64)
  timezone: string;

  @IsOptional()
  @Matches(DATE)
  @IsISO8601({ strict: true })
  deadline?: string;
}

class ShowDto {
  @IsBoolean()
  show: boolean;
}

class PartnerDto {
  @IsEmail()
  @MaxLength(320)
  email: string;
}

class TokenDto {
  @IsString()
  @Length(20, 100)
  token: string;
}

class AnswerDto extends TokenDto {
  @IsIn(PACT_ANSWERS)
  answer: PactAnswer;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

class AcceptDto extends TokenDto {
  @IsString()
  @Matches(/\S/)
  @Length(1, 80)
  name: string;
}

class ReactDto extends TokenDto {
  @IsUUID()
  checkInId: string;

  @IsIn(PACT_REACTIONS)
  type: PactReactionType;
}

const LINK_LIMIT = { default: { limit: 30, ttl: 60_000 } };

/** Pages opened from an email. The token is the only key; GETs never change anything. */
@Public()
@Throttle(LINK_LIMIT)
@Controller('pact-links')
export class PactLinksController {
  constructor(private readonly links: PactLinksService) {}

  @Get('check-in')
  checkIn(@Query() q: TokenDto) {
    return this.links.checkIn(q.token);
  }

  @Post('check-in')
  @HttpCode(200)
  answer(@Body() dto: AnswerDto) {
    return this.links.answer(dto.token, dto.answer, dto.note);
  }

  @Get('partner')
  partner(@Query() q: TokenDto) {
    return this.links.partner(q.token);
  }

  @Post('partner/accept')
  @HttpCode(200)
  accept(@Body() dto: AcceptDto) {
    return this.links.accept(dto.token, dto.name);
  }

  @Post('partner/decline')
  @HttpCode(200)
  decline(@Body() dto: TokenDto) {
    return this.links.decline(dto.token);
  }

  @Post('partner/leave')
  @HttpCode(204)
  leave(@Body() dto: TokenDto) {
    return this.links.leave(dto.token);
  }

  @Post('partner/block')
  @HttpCode(204)
  block(@Body() dto: TokenDto) {
    return this.links.block(dto.token);
  }

  @Post('partner/react')
  @HttpCode(200)
  react(@Body() dto: ReactDto) {
    return this.links.react(dto.token, dto.checkInId, dto.type);
  }
}

const CHANGE_LIMIT = { default: { limit: 30, ttl: 3600_000 } };

/** A signed-in person's own pacts. */
@Controller('pacts')
export class PactsController {
  constructor(private readonly pacts: PactsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.pacts.list(user.id);
  }

  @Get('preview')
  preview(@Query() q: PreviewDto) {
    return this.pacts.preview(q.rhythm, q.timezone, q.deadline);
  }

  @Throttle(CHANGE_LIMIT)
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreatePactDto) {
    return this.pacts.create(user.id, dto);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.pacts.get(user.id, id);
  }

  @Throttle(CHANGE_LIMIT)
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePactDto) {
    return this.pacts.update(user.id, id, dto);
  }

  @Post(':id/profile')
  @HttpCode(200)
  profile(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ShowDto) {
    return this.pacts.setShowOnProfile(user.id, id, dto.show);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.pacts.cancel(user.id, id);
  }

  @Post(':id/resume')
  @HttpCode(200)
  resume(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.pacts.resume(user.id, id);
  }

  @Throttle(CHANGE_LIMIT)
  @Post(':id/partners')
  addPartner(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PartnerDto) {
    return this.pacts.addPartner(user.id, id, dto.email);
  }

  @Delete(':id/partners/:partnerId')
  removePartner(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('partnerId', ParseUUIDPipe) partnerId: string) {
    return this.pacts.removePartner(user.id, id, partnerId);
  }
}
