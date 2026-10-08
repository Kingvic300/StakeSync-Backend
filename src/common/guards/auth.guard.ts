import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { ADMIN_PERMISSION, IS_PUBLIC, OPTIONAL_AUTH, PERMISSIONS, type AdminRole, type AuthUser, type Permission } from '../auth.js';
import { forbidden } from '../errors.js';

interface TokenPayload {
  sub: string;
  sid: string;
  adm?: AdminRole;
}

export function bearer(req: Pick<Request, 'headers'>) {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
}

/** Global guard: every route needs a valid access token unless marked @Public or @OptionalAuth. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext) {
    if (ctx.getType() !== 'http') return true;
    const targets = [ctx.getHandler(), ctx.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets);
    const optional = this.reflector.getAllAndOverride<boolean>(OPTIONAL_AUTH, targets);
    const permission = this.reflector.getAllAndOverride<Permission | undefined>(ADMIN_PERMISSION, targets);
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const token = bearer(req);

    if (token) {
      try {
        const p = await this.jwt.verifyAsync<TokenPayload>(token);
        req.user = { id: p.sub, sessionId: p.sid, adminRole: p.adm };
      } catch {
        if (!isPublic && !optional) throw new UnauthorizedException();
      }
    }
    if (isPublic || optional) return true;
    if (!req.user) throw new UnauthorizedException();

    if (permission) {
      const role = req.user.adminRole;
      if (!role || !(PERMISSIONS[permission] as readonly AdminRole[]).includes(role)) {
        throw forbidden("Your admin role can't do this. Ask a super admin if you need access.");
      }
    }
    return true;
  }
}
