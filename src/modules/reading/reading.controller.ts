import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import type { Response } from 'express';
import { CurrentUser, type AuthUser } from '../../common/auth.js';
import { BOOK_MAX_BYTES } from './books.js';
import { ReadingService } from './reading.service.js';

class DraftDto {
  @IsInt()
  @Min(1)
  from: number;

  @IsInt()
  @Min(1)
  to: number;

  @IsInt()
  @Min(3)
  @Max(10)
  count: number;
}

class PingDto {
  @IsInt()
  @Min(0)
  @Max(20_000)
  page: number;

  /** The reader is going away (tab hidden, closed or left): count up to now, then stop the clock. */
  @IsOptional()
  @IsBoolean()
  pause?: boolean;

  /** Every page shown for a couple of seconds since the last ping, not just the current one. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  pages?: number[];
}

class CheckDto {
  @IsString()
  @Length(8, 32)
  token: string;
}

class AnswersDto {
  @IsArray()
  @ArrayMaxSize(10)
  @IsInt({ each: true })
  answers: number[];
}

const MIME = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8' };

@Controller('reading')
export class ReadingController {
  constructor(private readonly reading: ReadingService) {}

  /** A host uploads the book for a reading challenge. */
  @Throttle({ default: { limit: 15, ttl: 3600_000 } })
  @Post('books')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: BOOK_MAX_BYTES } }))
  upload(@CurrentUser() user: AuthUser, @UploadedFile() file: Express.Multer.File | undefined) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose a book to upload.');
    return this.reading.upload(user.id, file);
  }

  @Get('books/:id')
  book(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.reading.ownBook(user.id, id);
  }

  /** AI-written draft questions the host edits before publishing. */
  @Throttle({ default: { limit: 40, ttl: 3600_000 } })
  @Post('books/:id/questions')
  @HttpCode(200)
  draft(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DraftDto) {
    return this.reading.draftQuestions(user.id, id, dto.from, dto.to, dto.count);
  }

  @Get(':slug/today')
  today(@CurrentUser() user: AuthUser, @Param('slug') slug: string) {
    return this.reading.today(user.id, slug);
  }

  /** The book file. Private: only the host and people in the challenge. */
  @Get(':slug/file')
  async file(@CurrentUser() user: AuthUser, @Param('slug') slug: string, @Res() res: Response) {
    const b = await this.reading.file(user.id, slug);
    res.setHeader('Content-Type', MIME[b.format]);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Disposition', 'inline');
    res.send(b.data);
  }

  /** A few pages of a PDF book. Readers fetch the chunk they're on and the next one, not the whole file. */
  @Throttle({ default: { limit: 600, ttl: 3600_000 } })
  @Get(':slug/chunks/:index')
  async chunk(@CurrentUser() user: AuthUser, @Param('slug') slug: string, @Param('index', ParseIntPipe) index: number, @Res() res: Response) {
    const c = await this.reading.chunk(user.id, slug, index);
    res.setHeader('Content-Type', 'application/pdf');
    // A chunk never changes, so the browser can keep it for the whole challenge.
    res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
    res.setHeader('Content-Disposition', 'inline');
    res.send(c.data);
  }

  @Get(':slug/pages')
  pages(@CurrentUser() user: AuthUser, @Param('slug') slug: string, @Query('from', ParseIntPipe) from: number, @Query('to', ParseIntPipe) to: number) {
    return this.reading.pages(user.id, slug, from, to);
  }

  // Every 30 seconds, plus page turns at most every 10 seconds.
  @Throttle({ default: { limit: 600, ttl: 3600_000 } })
  @Post(':slug/ping')
  @HttpCode(200)
  ping(@CurrentUser() user: AuthUser, @Param('slug') slug: string, @Body() dto: PingDto) {
    return this.reading.ping(user.id, slug, dto.page, dto.pause === true, dto.pages ?? []);
  }

  @Post(':slug/check')
  @HttpCode(200)
  check(@CurrentUser() user: AuthUser, @Param('slug') slug: string, @Body() dto: CheckDto) {
    return this.reading.answerCheck(user.id, slug, dto.token);
  }

  @Throttle({ default: { limit: 30, ttl: 3600_000 } })
  @Get(':slug/quiz')
  quiz(@CurrentUser() user: AuthUser, @Param('slug') slug: string) {
    return this.reading.quiz(user.id, slug);
  }

  @Throttle({ default: { limit: 20, ttl: 3600_000 } })
  @Post(':slug/quiz')
  @HttpCode(200)
  submit(@CurrentUser() user: AuthUser, @Param('slug') slug: string, @Body() dto: AnswersDto) {
    return this.reading.submitQuiz(user.id, slug, dto.answers);
  }
}
