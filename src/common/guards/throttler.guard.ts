import { type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { InjectThrottlerOptions, InjectThrottlerStorage, ThrottlerGuard, type ThrottlerModuleOptions, type ThrottlerStorage } from '@nestjs/throttler';
import type { Request } from 'express';
import { bearer } from './auth.guard.js';

/**
 * Rate limits per signed-in person, or per IP when signed out. Only a token that verifies counts,
 * so forging tokens can't buy fresh limits.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storage: ThrottlerStorage,
    reflector: Reflector,
    private readonly jwt: JwtService,
  ) {
    super(options, storage, reflector);
  }

  /**
   * HTTP only. Global guards also run on WebSocket messages, where there's no request or response,
   * so the throttler would crash reading headers. The gateway checks its own token on connect.
   */
  protected override async shouldSkip(context: ExecutionContext) {
    return context.getType() !== 'http';
  }

  protected override async getTracker(req: Record<string, unknown>) {
    const token = bearer(req as unknown as Request);
    if (token) {
      try {
        const p = await this.jwt.verifyAsync<{ sub: string }>(token, { algorithms: ['HS256'] });
        return `user:${p.sub}`;
      } catch {
        // fall through to IP
      }
    }
    return `ip:${(req as unknown as Request).ip ?? 'unknown'}`;
  }
}
