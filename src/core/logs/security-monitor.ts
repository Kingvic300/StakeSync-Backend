import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { NextFunction, Request, Response } from 'express';
import type { AuthUser } from '../../common/auth.js';
import { Events, type TamperingEvent } from '../../common/events.js';
import type { IpBlocklistService } from '../security/ip-blocklist.service.js';
import type { LogsService } from './logs.service.js';
import { requestInfo } from './request-logger.js';

/**
 * Records requests the Stake-Sync apps never send: rewritten or spoofed headers, foreign origins,
 * attack strings in the URL, scanner probes and prototype-pollution keys. It only records; the
 * normal guards, validation and CORS still decide what is allowed.
 */

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
/** Headers that ask a server or proxy to treat the request as another method or path. */
const OVERRIDE_HEADERS = ['x-http-method-override', 'x-http-method', 'x-method-override', 'x-original-url', 'x-rewrite-url', 'x-original-method'];
const REQUEST_ID = /^[A-Za-z0-9-]{8,36}$/;

const ATTACKS: [string, RegExp][] = [
  ['path traversal', /\.\.[/\\]|%2e%2e|%252e|\.\.%2f|\.\.%5c/i],
  ['null byte', /%00|\u0000/],
  // `javascript:` only with a call after it, so a search for "javascript: basics" isn't an attack.
  ['script injection', /<\s*script|javascript:[^\s]*\(|on(error|load)\s*=|<\s*svg[^>]*on\w+\s*=|<\s*iframe/i],
  ['SQL injection', /\bunion\b[\s\S]{0,20}\bselect\b|information_schema|'\s*or\s+'?\d+'?\s*=\s*'?\d|\bsleep\s*\(\s*\d|\bwaitfor\s+delay\b|;\s*drop\s+table|\bpg_sleep\b/i],
  ['code injection', /\$\{jndi:|\$\{env:|\$\(\s*(curl|wget|bash|sh)\b|;\s*(curl|wget)\s+https?:/i],
];

/** Paths only vulnerability scanners ask for: this API has no PHP, WordPress, dotfiles or admin panels. */
const PROBE = /(^|\/)(\.env|\.git|\.svn|\.hg|\.ds_store|\.aws|\.ssh|wp-admin|wp-login|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|server-status|server-info|actuator|cgi-bin|vendor\/phpunit|boaform|hnap1|telescope|_ignition|console|solr|jenkins|manager\/html)(\/|$|\?)|\.(php|asp|aspx|jsp|cgi|bak|sql|old|swp)(\?|$)/i;
const SCANNERS = /sqlmap|nikto|nmap|masscan|zgrab|nuclei|acunetix|wpscan|dirbuster|gobuster|ffuf|feroxbuster|burpsuite|burp collaborator|nessus|openvas|w3af|havij|jaeles|whatweb|wfuzz|arachni|netsparker|qualys/i;

/** True when an object (body or query) carries keys that would rewrite JavaScript prototypes. */
function pollutes(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 6) return false;
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'prototype' || (key === 'constructor' && typeof (value as Record<string, unknown>)[key] === 'object')) return true;
    if (pollutes((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function hostOf(url: string | undefined) {
  try {
    return url ? new URL(url).hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

export interface SecurityMonitorOptions {
  /** Browser origins the apps run on (the CORS list). */
  origins: string[];
  /** The API's public URL; requests naming another host in `Host` are flagged. */
  apiUrl?: string;
  /** Trusted proxy hops. With none, any X-Forwarded-For came from the client itself. */
  trustProxy: number;
  /** Signed-in accounts that send attacks are flagged through this. */
  events?: EventEmitter2;
  /** Addresses probing for secrets or running scanners are blocked through this. */
  blocklist?: Pick<IpBlocklistService, 'autoBlock'>;
}

export function securityMonitor(logs: LogsService, opts: SecurityMonitorOptions) {
  const origins = new Set(opts.origins.map((o) => o.replace(/\/$/, '').toLowerCase()));
  const apiHost = hostOf(opts.apiUrl);
  const hostChecked = apiHost && apiHost !== 'localhost' && apiHost !== '127.0.0.1';

  return (req: Request, res: Response, next: NextFunction) => {
    let attack: { event: string; reason: string } | null = null;
    try {
      const info = requestInfo(req);
      const flag = (event: string, message: string, meta: Record<string, unknown> = {}, level: 'warn' | 'error' = 'warn') => logs.security(event, message, info, meta, level);
      const h = req.headers;

      if (!METHODS.has(req.method)) flag('bad_method', `Request with the ${req.method} method`, { method: req.method });

      const overrides = OVERRIDE_HEADERS.filter((name) => h[name] !== undefined);
      if (overrides.length) flag('header_tampering', `Request carried ${overrides.join(', ')}`, { headers: Object.fromEntries(overrides.map((n) => [n, String(h[n]).slice(0, 200)])) });

      if (opts.trustProxy === 0 && h['x-forwarded-for'] !== undefined) {
        flag('ip_spoofing', 'Client sent its own X-Forwarded-For header', { claimed: String(h['x-forwarded-for']).slice(0, 200) });
      }

      const host = String(h.host ?? '').split(':')[0].toLowerCase();
      // Hostnames only: platform health checks and internal routing use bare IPs.
      if (hostChecked && host && host !== apiHost && !/^[\d.]+$|^\[/.test(host)) {
        flag('host_header_mismatch', `Request for host ${host}`, { host: host.slice(0, 200) });
      }

      const origin = typeof h.origin === 'string' ? h.origin.replace(/\/$/, '').toLowerCase() : null;
      if (origin && !origins.has(origin)) flag('bad_origin', `Request from origin ${origin.slice(0, 120)}`, { origin: origin.slice(0, 200) });

      const rid = h['x-request-id'];
      if (rid !== undefined && !(typeof rid === 'string' && REQUEST_ID.test(rid))) flag('bad_request_id', 'Request with a malformed X-Request-Id', { value: String(rid).slice(0, 100) });

      const ua = String(h['user-agent'] ?? '');
      const raw = req.originalUrl ?? req.url;
      // Nobody using the apps asks for /.env or runs sqlmap: block the address, not just log it.
      const block = (reason: string) => void opts.blocklist?.autoBlock(req.ip, reason).catch(() => undefined);
      if (SCANNERS.test(ua)) {
        flag('scanner', `Vulnerability scanner: ${ua.slice(0, 80)}`);
        block(`Vulnerability scanner (${ua.slice(0, 60)})`);
      }
      if (PROBE.test(raw.split('#')[0])) {
        flag('probe', `Scanner probe for ${raw.split('?')[0].slice(0, 120)}`);
        block(`Probed ${raw.split('?')[0].slice(0, 120)}`);
      }

      let decoded = raw;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        flag('malformed_url', 'Request with broken URL encoding');
      }
      const hit = ATTACKS.find(([, re]) => re.test(raw) || re.test(decoded));
      if (hit) {
        flag('attack_pattern', `${hit[0]} attempt in the URL`, { kind: hit[0] }, 'error');
        attack = { event: 'attack_pattern', reason: `a request from your account contained a ${hit[0]} attack` };
      }

      if (pollutes(req.query) || pollutes(req.body)) {
        flag('prototype_pollution', 'Request tried to set __proto__ or constructor keys', {}, 'error');
        attack = { event: 'prototype_pollution', reason: 'a request from your account tried to tamper with how our servers read data' };
      }
    } catch {
      // Monitoring must never break a request.
    }
    // Who sent it is only known after the auth guard, so flag the account once the response is done.
    if (attack && opts.events) {
      const found = attack;
      res.on('finish', () => {
        const userId = (req as Request & { user?: AuthUser }).user?.id;
        if (userId) opts.events!.emit(Events.AccountTampering, { userId, ...found, requestId: (req as Request & { id?: string }).id ?? null } satisfies TamperingEvent);
      });
    }
    next();
  };
}
