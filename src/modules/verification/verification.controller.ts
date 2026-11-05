import { Body, Controller, Get, HttpCode, Param, ParseFilePipeBuilder, ParseUUIDPipe, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import type { Response } from 'express';
import { CurrentUser, Public, type AuthUser } from '../../common/auth.js';
import { VerificationService } from './verification.service.js';
import { ProofsService } from './proofs.service.js';
import { steamEnabled } from './clients/steam.js';
import { twitchEnabled } from './clients/twitch.js';
import { tiktokEnabled } from './clients/posts.js';
import { healthEnabled } from '../../common/providers.js';

class PhotoDto {
  @IsString()
  challengeId: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

class PostDto {
  @IsString()
  challengeId: string;

  @IsString()
  @MaxLength(500)
  url: string;
}

class ClaimDto {
  @IsString()
  challengeId: string;

  @IsString()
  @Length(10, 500, { message: 'Say what you did today in 10 to 500 characters.' })
  note: string;
}

class VoteDto {
  @IsBoolean()
  confirm: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

class PlaceDto {
  @IsString()
  challengeId: string;

  @IsString()
  @Length(2, 80)
  name: string;

  @IsNumber()
  @Min(-90)
  @Max(90)
  lat: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng: number;
}

class CheckinDto {
  @IsString()
  challengeId: string;

  @IsNumber()
  @Min(-90)
  @Max(90)
  lat: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng: number;

  /** Metres, as the browser or phone reports it */
  @IsNumber()
  @Min(0)
  @Max(100_000)
  accuracy: number;
}

class CameraDto {
  @IsString()
  challengeId: string;

  @IsInt()
  @Min(1)
  @Max(2000)
  reps: number;

  @IsInt()
  @Min(1)
  @Max(7200)
  durationSec: number;

  /** Joint angles sampled during the set (about 10 per second). */
  @IsArray()
  @ArrayMaxSize(80_000)
  @IsNumber({}, { each: true })
  angles: number[];

  @IsDateString()
  startedAt: string;
}

class HealthSample {
  @IsDateString()
  start: string;

  @IsDateString()
  end: string;

  @IsInt()
  @Min(0)
  steps: number;
}

class HealthDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  steps?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  distanceM?: number;

  @IsIn(['healthkit', 'health_connect'])
  source: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => HealthSample)
  samples?: HealthSample[];
}

class HostDecisionDto {
  @IsBoolean()
  approve: boolean;

  @IsString()
  @Length(3, 500, { message: 'Add a short reason. The participant sees it.' })
  reason: string;
}

class ReportDto {
  @IsString()
  @Length(10, 500, { message: 'Tell us what looks wrong in at least a sentence.' })
  reason: string;
}

const VIDEO_MAX_BYTES = 30 * 1024 * 1024;
/** Photo-challenge clips are capped at 60 seconds in the app; camera sets record up to 3 minutes. */
const VIDEO_MAX_SECONDS = 180;

class VideoDto {
  @IsString()
  challengeId: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /** Measured by the app before upload. */
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(VIDEO_MAX_SECONDS)
  durationSec: number;
}

const video = new ParseFilePipeBuilder()
  .addFileTypeValidator({ fileType: /^video\/(mp4|webm|quicktime)$/ })
  .addMaxSizeValidator({ maxSize: VIDEO_MAX_BYTES })
  .build();

const image = new ParseFilePipeBuilder()
  .addFileTypeValidator({ fileType: /^image\/(jpeg|png|webp|heic)$/ })
  .addMaxSizeValidator({ maxSize: 12 * 1024 * 1024 })
  .build();

/** Confirming a held automatic day needs no reason; rejecting one should give it. */
class CheckDecisionDto {
  @IsBoolean()
  approve: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

@Controller('verification')
export class VerificationController {
  constructor(
    private readonly proofs: ProofsService,
    private readonly verification: VerificationService,
  ) {}

  @Throttle({ default: { limit: 20, ttl: 3600_000 } })
  @Post('proofs/photo')
  @UseInterceptors(FileInterceptor('file'))
  photo(@CurrentUser() user: AuthUser, @Body() dto: PhotoDto, @UploadedFile(image) file: Express.Multer.File) {
    return this.proofs.submitPhoto(user.id, dto.challengeId, file.buffer, dto.note ?? '');
  }

  @Throttle({ default: { limit: 30, ttl: 3600_000 } })
  @Post('proofs/post')
  post(@CurrentUser() user: AuthUser, @Body() dto: PostDto) {
    return this.proofs.submitPost(user.id, dto.challengeId, dto.url);
  }

  /** Checks that need keys we may not have yet, so the apps can hide them. */
  @Public()
  @Get('providers')
  providers() {
    return { steam: steamEnabled(), twitch: twitchEnabled(), health: healthEnabled(), tiktok: tiktokEnabled() };
  }

  @Throttle({ default: { limit: 20, ttl: 3600_000 } })
  @Post('proofs/claim')
  claim(@CurrentUser() user: AuthUser, @Body() dto: ClaimDto) {
    return this.proofs.submitClaim(user.id, dto.challengeId, dto.note);
  }

  /** Other members' days to confirm. */
  @Get('challenges/:challengeId/claims')
  claims(@CurrentUser() user: AuthUser, @Param('challengeId') challengeId: string) {
    return this.proofs.claimsToConfirm(user.id, challengeId);
  }

  @Throttle({ default: { limit: 120, ttl: 3600_000 } })
  @Post('claims/:id/vote')
  @HttpCode(200)
  vote(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: VoteDto) {
    return this.proofs.voteClaim(user.id, id, dto.confirm, dto.reason);
  }

  @Post('checkin/place')
  @HttpCode(200)
  place(@CurrentUser() user: AuthUser, @Body() dto: PlaceDto) {
    return this.proofs.setCheckinPlace(user.id, dto.challengeId, dto);
  }

  @Throttle({ default: { limit: 30, ttl: 3600_000 } })
  @Post('proofs/checkin')
  checkin(@CurrentUser() user: AuthUser, @Body() dto: CheckinDto) {
    return this.proofs.submitCheckin(user.id, dto.challengeId, dto);
  }

  @Throttle({ default: { limit: 60, ttl: 3600_000 } })
  @Post('proofs/camera')
  camera(@CurrentUser() user: AuthUser, @Body() dto: CameraDto) {
    return this.proofs.submitCamera(user.id, dto.challengeId, dto);
  }

  /** Called by the mobile app after reading Apple Health or Health Connect. */
  @Throttle({ default: { limit: 60, ttl: 3600_000 } })
  @Post('health/sync')
  health(@CurrentUser() user: AuthUser, @Body() dto: HealthDto) {
    return this.proofs.syncHealth(user.id, dto);
  }

  /** Today's code to show in the photo, for challenges with fair-play checks. */
  @Get('proofs/:challengeId/code')
  photoCode(@CurrentUser() user: AuthUser, @Param('challengeId') challengeId: string) {
    return this.proofs.todayCode(user.id, challengeId);
  }

  @Get('proofs/:challengeId')
  mine(@CurrentUser() user: AuthUser, @Param('challengeId') challengeId: string) {
    return this.proofs.mine(user.id, challengeId);
  }

  /** Host review: every submission to a challenge you created or your organization runs. */
  @Get('challenges/:challengeId/submissions')
  submissions(@CurrentUser() user: AuthUser, @Param('challengeId') challengeId: string) {
    return this.proofs.hostSubmissions(user.id, challengeId);
  }

  @Throttle({ default: { limit: 300, ttl: 3600_000 } })
  @Post('submissions/:id/review')
  reviewSubmission(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: HostDecisionDto) {
    return this.proofs.hostReview(user.id, id, dto.approve, dto.reason.trim());
  }

  @Throttle({ default: { limit: 50, ttl: 3600_000 } })
  /** The host confirms or rejects a day held for review (a big paste, code matching another member). */
  @Post('checks/:id/decide')
  decideCheck(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CheckDecisionDto) {
    return this.verification.hostDecide(user.id, id, dto.approve, dto.reason);
  }

  @Post('checks/:id/report')
  reportCheck(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReportDto) {
    return this.proofs.hostReport(user.id, id, dto.reason.trim());
  }

  @Throttle({ default: { limit: 20, ttl: 3600_000 } })
  @Post('proofs/video')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: VIDEO_MAX_BYTES } }))
  video(@CurrentUser() user: AuthUser, @Body() dto: VideoDto, @UploadedFile(video) file: Express.Multer.File) {
    return this.proofs.submitVideo(user.id, dto.challengeId, file.buffer, dto.note ?? '', dto.durationSec);
  }

  /** The app records a camera set and attaches the clip right after sending the set. */
  @Throttle({ default: { limit: 60, ttl: 3600_000 } })
  @Post('proofs/:id/clip')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: VIDEO_MAX_BYTES } }))
  clip(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @UploadedFile(video) file: Express.Multer.File) {
    return this.proofs.attachClip(user.id, id, file.buffer);
  }

  /** The proof's photo or video; ?part=clip for the video attached to a camera set. */
  @Get('proofs/file/:id')
  async file(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('part') part: string | undefined, @Res() res: Response) {
    const f = await this.proofs.file(id, { id: user.id, admin: Boolean(user.adminRole) }, part === 'clip' ? 'clip' : 'main');
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(f.data);
  }
}
