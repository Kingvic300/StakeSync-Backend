import type { NextFunction, Request, Response } from 'express';

/**
 * Behind Cloudflare, `req.ip` is a proxy's address, so every visitor would share one rate limit,
 * one login record and one fraud signal. Cloudflare puts the visitor's address in
 * CF-Connecting-IP and overwrites any value the visitor sends, so it can be trusted, but only
 * when every request really comes through Cloudflare (as on Render). Unset, nothing changes.
 */
export function clientIp(header: string | undefined) {
  const name = header?.trim().toLowerCase();
  return (req: Request, _res: Response, next: NextFunction) => {
    if (name) {
      const raw = req.headers[name];
      const value = (Array.isArray(raw) ? raw[0] : raw)?.split(',')[0]?.trim();
      if (value && /^[0-9a-f.:]{3,45}$/i.test(value)) Object.defineProperty(req, 'ip', { value, configurable: true });
    }
    next();
  };
}
