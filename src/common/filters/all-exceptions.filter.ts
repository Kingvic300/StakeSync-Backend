import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';

/**
 * People never see stack traces, raw provider errors or framework messages. Known errors keep their
 * plain message; everything else is logged with a reference and replaced with a next step.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly log = new Logger('Errors');

  catch(err: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') throw err;
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request>();
    const ref = randomUUID().slice(0, 8);

    if (err instanceof ThrottlerException) {
      return res.status(429).json({ code: 'rate_limited', message: "You're going a bit fast. Wait a moment and try again." });
    }

    if (err instanceof HttpException) {
      const status = err.getStatus();
      const body = err.getResponse() as { code?: string; message?: string | string[]; details?: unknown };
      if (body && typeof body === 'object' && body.code) {
        return res.status(status).json({ code: body.code, message: body.message, details: body.details });
      }
      if (status === HttpStatus.BAD_REQUEST && Array.isArray(body?.message)) {
        // class-validator output: keep it readable, it describes the person's own input.
        return res.status(400).json({ code: 'invalid_input', message: 'Some details need fixing.', details: { fields: body.message } });
      }
      if (status === HttpStatus.UNAUTHORIZED) return res.status(401).json({ code: 'unauthorized', message: 'Please sign in again.' });
      if (status === HttpStatus.FORBIDDEN) return res.status(403).json({ code: 'forbidden', message: "You don't have access to this." });
      if (status === HttpStatus.NOT_FOUND) return res.status(404).json({ code: 'not_found', message: "We couldn't find that." });
      if (status < 500) return res.status(status).json({ code: 'bad_request', message: 'That request could not be completed. Check the details and try again.' });
    }

    this.log.error(`[${ref}] ${req.method} ${req.url}`, err instanceof Error ? err.stack : String(err));
    return res.status(500).json({
      code: 'server_error',
      message: "Something went wrong on our side. Your money is safe. Please try again, and contact support if it keeps happening.",
      ref,
    });
  }
}
