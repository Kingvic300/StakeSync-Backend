import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsOptional, IsString, Length, Matches, ValidateNested } from 'class-validator';
import { CurrentUser, Public, type AuthUser } from '../../common/auth.js';
import { AssistantService } from './assistant.service.js';

class MessageDto {
  @IsIn(['user', 'assistant'])
  role: 'user' | 'assistant';

  @IsString()
  @Length(1, 2000)
  content: string;
}

class ChatDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => MessageDto)
  messages: MessageDto[];

  /** The app page the person is on, for context. */
  @IsOptional()
  @IsString()
  @Matches(/^\/[\w\-/.?=&%]{0,200}$/)
  page?: string;
}

/**
 * The help bot. Open to everyone, signed in or not, with tight limits since each answer costs.
 * Signed in, it also sees that person's own balance and challenges (never anyone else's).
 */
@Controller('assistant')
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  @Public()
  @Get()
  status() {
    return this.assistant.status();
  }

  @Public()
  @Throttle({ default: { limit: 40, ttl: 3600_000 }, burst: { limit: 5, ttl: 10_000 } })
  @Post('chat')
  @HttpCode(200)
  chat(@Req() req: Request, @Body() dto: ChatDto, @CurrentUser() user?: AuthUser) {
    const last = dto.messages[dto.messages.length - 1];
    if (last.role !== 'user') return { answer: '' };
    // Limits follow the person when signed in, else their address.
    return this.assistant.ask(user ? `u:${user.id}` : `ip:${req.ip ?? 'unknown'}`, dto.messages, dto.page, user?.id);
  }
}
