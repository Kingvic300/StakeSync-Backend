import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { ThrottlerException } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Events, type TamperingEvent } from '../events.js';
import type { LogsService } from '../../core/logs/logs.service.js';
import { requestInfo } from '../../core/logs/request-logger.js';

/**
 * Refusals that point at tampering or fraud, by error code. Logged as security events here, so every
 * place that throws them is covered. Level `error` marks the ones that mean an attack in progress.
 */
const SECURITY_CODES: Record<string, { event: string; message: string; level: 'warn' | 'error'; flag?: string }> = {
  signature_used: {
    event: 'tx_signature_reused',
    message: 'A transaction already used for another payment was submitted again',
    level: 'error',
    flag: 'a payment confirmation reused a transaction that was already counted for another payment',
  },
  transfer_mismatch: {
    event: 'payment_tx_mismatch',
    message: 'A transaction that does not match its payment was submitted',
    level: 'error',
    flag: "a payment confirmation used a transaction that doesn't match the payment",
  },
};

/**
 * Fields no form in the apps sends that would change money, rank or permissions. Sending one is a
 * hand-made request trying to raise a balance or a role, so the account is flagged, not just logged.
 */
const PROTECTED_FIELD = /credit|balance|amount|price|cost|fee|stake|payout|reward|bonus|refund|paid|role|admin|permission|status|verified|approved|score|reputation|tier|premium|owner|userid|user_id|wallet/i;

/**
 * People never see stack traces, raw provider errors or framework messages. Known errors keep their
 * plain message; everything else is recorded in the error log and replaced with a next step plus a
 * reference support can look up.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    private readonly logs?: LogsService,
    private readonly events?: EventEmitter2,
  ) {}

  /** Restricts the signed-in account and tells its owner why (see AccountFlagsService). */
  private flagAccount(info: ReturnType<typeof requestInfo>, event: string, reason: string) {
    if (!info.userId || !this.events) return;
    this.events.emit(Events.AccountTampering, { userId: info.userId, event, reason, requestId: info.requestId } satisfies TamperingEvent);
  }

  /**
   * Input the apps never send: fields a form doesn't have (mass assignment), ids that aren't ids,
   * broken JSON, oversized bodies, files of a type the app wouldn't pick. Someone is hand-crafting requests.
   */
  private tampering(status: number, body: { message?: string | string[] } | undefined, route: string, info: ReturnType<typeof requestInfo>) {
    if (!this.logs) return;
    const messages = Array.isArray(body?.message) ? body.message : typeof body?.message === 'string' ? [body.message] : [];
    const extra = messages.filter((m) => /should not exist/.test(m));
    if (status === HttpStatus.BAD_REQUEST && extra.length) {
      const fields = extra.map((m) => m.replace(/^property /, '').replace(/ should not exist$/, '')).slice(0, 20);
      const sensitive = fields.filter((f) => PROTECTED_FIELD.test(f));
      this.logs.security('unexpected_fields', `Request to ${route} set fields the app never sends`, info, { fields }, sensitive.length ? 'error' : 'warn');
      // Writes only: a stale page sending an old query field on a read shouldn't cost anyone their account.
      if (sensitive.length && info.method !== 'GET' && info.method !== 'HEAD') this.flagAccount(info, 'unexpected_fields', `a request tried to change protected values (${sensitive.slice(0, 5).join(', ')}) that the app never lets you set`);
    } else if (status === HttpStatus.BAD_REQUEST && messages.some((m) => /\((uuid|numeric string|boolean string|enum) .*expected\)/i.test(m))) {
      this.logs.security('tampered_id', `Request to ${route} used an id the app would never send`, info);
    } else if (status === HttpStatus.BAD_REQUEST && messages.some((m) => /json/i.test(m))) {
      this.logs.security('malformed_body', `Broken JSON sent to ${route}`, info);
    } else if (status === HttpStatus.PAYLOAD_TOO_LARGE) {
      this.logs.security('oversized_request', `Request body over the size limit on ${route}`, info);
    } else if (status === HttpStatus.UNPROCESSABLE_ENTITY && messages.some((m) => /file type|expected type|mimetype/i.test(m))) {
      this.logs.security('bad_upload', `File of a type the app doesn't allow sent to ${route}`, info);
    }
  }

  catch(err: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') throw err;
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request>();
    const info = requestInfo(req);

    if (err instanceof ThrottlerException) {
      this.logs?.security('rate_limited', `Rate limit hit on ${info.method} ${info.path?.split('?')[0]}`, info);
      return res.status(429).json({ code: 'rate_limited', message: "You're going a bit fast. Wait a moment and try again." });
    }

    if (err instanceof HttpException) {
      const status = err.getStatus();
      const body = err.getResponse() as { code?: string; message?: string | string[]; details?: unknown };
      const route = `${info.method} ${info.path?.split('?')[0]}`;
      if (status === HttpStatus.FORBIDDEN && info.path?.startsWith('/api/admin')) {
        this.logs?.security('admin_forbidden', `Blocked admin request to ${route}`, info);
      } else if (status === HttpStatus.FORBIDDEN && (!body?.code || body.code === 'forbidden')) {
        // Plain "no access" refusals only; 403s that ask for a step (connect an account, verify) are not attacks.
        this.logs?.security('access_denied', `Blocked request to ${route}`, info);
      }
      const flagged = body?.code ? SECURITY_CODES[body.code] : undefined;
      if (flagged) {
        this.logs?.security(flagged.event, `${flagged.message} (${route})`, info, {}, flagged.level);
        if (flagged.flag) this.flagAccount(info, flagged.event, flagged.flag);
      }
      this.tampering(status, body, route, info);
      if (body && typeof body === 'object' && body.code) {
        return res.status(status).json({ code: body.code, message: body.message, details: body.details });
      }
      if (status === HttpStatus.BAD_REQUEST && Array.isArray(body?.message)) {
        // class-validator output: keep it readable, it describes the person's own input.
        return res.status(400).json({ code: 'invalid_input', message: 'Some details need fixing.', details: { fields: body.message } });
      }
      if (status === HttpStatus.BAD_REQUEST && typeof body?.message === 'string' && /json/i.test(body.message)) {
        return res.status(400).json({ code: 'invalid_json', message: 'That request wasn’t valid JSON.' });
      }
      if (status === HttpStatus.PAYLOAD_TOO_LARGE) return res.status(413).json({ code: 'too_large', message: 'That’s too large to upload. Try a smaller file.' });
      if (status === HttpStatus.UNAUTHORIZED) return res.status(401).json({ code: 'unauthorized', message: 'Please sign in again.' });
      if (status === HttpStatus.FORBIDDEN) return res.status(403).json({ code: 'forbidden', message: "You don't have access to this." });
      if (status === HttpStatus.NOT_FOUND) return res.status(404).json({ code: 'not_found', message: "We couldn't find that." });
      if (status < 500) return res.status(status).json({ code: 'bad_request', message: 'That request could not be completed. Check the details and try again.' });
    }

    // Body-parser errors (malformed JSON, oversized bodies) arrive as plain errors with a status.
    const parserStatus = (err as { status?: number; type?: string })?.status;
    if (parserStatus === 413) {
      this.logs?.security('oversized_request', `Request body over the size limit on ${info.method} ${info.path?.split('?')[0]}`, info);
      return res.status(413).json({ code: 'too_large', message: 'That request is too large.' });
    }
    if (parserStatus === 400 && (err as { type?: string }).type === 'entity.parse.failed') {
      this.logs?.security('malformed_body', `Broken JSON sent to ${info.method} ${info.path?.split('?')[0]}`, info);
      return res.status(400).json({ code: 'invalid_json', message: 'That request wasn’t valid JSON.' });
    }

    const ref = info.requestId ?? 'unknown';
    if (this.logs) void this.logs.error('HTTP', err, info);
    else console.error(`[${ref}]`, err);
    return res.status(500).json({
      code: 'server_error',
      message: "Something went wrong on our side. Your money is safe. Please try again, and contact support if it keeps happening.",
      ref,
    });
  }
}
