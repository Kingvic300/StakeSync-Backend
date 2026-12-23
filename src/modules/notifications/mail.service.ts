import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { errMsg } from '../../common/errors.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** "Stake-Sync <stakesync2@gmail.com>" or a bare address, as Brevo's sender object. */
export function parseSender(from: string) {
  const m = from.match(/^\s*(.*?)\s*<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/);
  if (m) return { name: m[1].replace(/^"|"$/g, '') || 'Stake-Sync', email: m[2] };
  return { name: 'Stake-Sync', email: from.trim() };
}

export interface MailAction {
  label: string;
  /** Full URL, or a path in the app. */
  href: string;
}

export interface MailOptions {
  /** Replaces the usual footer, for people whose email isn't governed by account settings. */
  footer?: { text: string; links?: MailAction[] };
}

/**
 * sent: the provider took it. failed: it didn't, so trying again is safe. unknown: no answer in time,
 * so it may have gone out and sending again could deliver it twice.
 */
export type MailResult = 'sent' | 'failed' | 'unknown';

/**
 * Email through Brevo (free plan: 300 emails a day). The sender must be verified in Brevo: a whole
 * domain, or a single address (e.g. a Gmail) until there's a domain, in which case Brevo sends from
 * its shared @brevosend.com domain. Without a key, emails are logged in development.
 */
@Injectable()
export class MailService {
  private readonly log = new Logger('Mail');
  private readonly key?: string;
  private readonly sender: { name: string; email: string };
  private readonly appUrl: string;

  constructor(config: ConfigService) {
    this.key = config.get('mail.brevoKey');
    this.sender = parseSender(config.get('mail.from') ?? 'Stake-Sync <stakesync2@gmail.com>');
    this.appUrl = config.get('appUrl') ?? '';
  }

  /** Best effort: never throws. The result matters only to callers that retry. */
  async send(to: string, subject: string, text: string, action?: MailAction | MailAction[], opts: MailOptions = {}): Promise<MailResult> {
    const url = (href: string) => (href.startsWith('http') ? href : `${this.appUrl}${href}`);
    const actions = (action ? [action].flat() : []).map((a) => ({ label: a.label, link: url(a.href) }));
    const footerLinks = (opts.footer?.links ?? []).map((a) => ({ label: a.label, link: url(a.href) }));
    const footer = opts.footer
      ? `${esc(opts.footer.text)}${footerLinks.map((a) => ` <a href="${esc(a.link)}" style="color:#64748b">${esc(a.label)}</a>`).join('')}`
      : 'You can choose which emails you get in Settings, Notifications. Questions? Reply to this email or write to stakesync2@gmail.com.';
    const paragraphs = text
      .split('\n\n')
      .map((p) => `<p style="margin:0 0 16px">${esc(p).replace(/\n/g, '<br>')}</p>`)
      .join('');
    const html = `<!doctype html><html><body style="margin:0;background:#f1f3f8;padding:24px 12px">
<div style="max-width:560px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:16px;line-height:1.55;color:#0f172a">
<div style="padding:4px 4px 16px;font-weight:800;font-size:20px;letter-spacing:-0.01em"><span style="display:inline-block;width:12px;height:12px;border-radius:3px;background:#2f5bff;margin-right:8px;vertical-align:middle"></span>Stake-Sync</div>
<div style="background:#ffffff;border-radius:20px;padding:28px 24px;border:1px solid #e4e7ee">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${esc(subject)}</h1>
${paragraphs}
${actions.length ? `<p style="margin:24px 0 4px">${actions.map((a) => `<a href="${esc(a.link)}" style="display:inline-block;background:#2f5bff;color:#ffffff;padding:13px 22px;margin:0 8px 8px 0;border-radius:12px;text-decoration:none;font-weight:700">${esc(a.label)}</a>`).join('')}</p>` : ''}
</div>
<p style="color:#64748b;font-size:13px;padding:16px 4px 0;margin:0">${footer}</p>
</div></body></html>`;

    if (!this.key) {
      // Links can carry one-time tokens; the server log only gets where they point, never the token.
      this.log.log(`[dev email] to=${to} subject="${subject}"${actions.map((a) => ` link=${a.link.split('?')[0]}`).join('')}`);
      if (process.env.NODE_ENV === 'production') return 'failed';
      for (const a of actions) console.log(`[dev email link] ${a.link}`);
      return 'sent';
    }
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': this.key, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          sender: this.sender,
          // Without an authenticated domain Brevo sends from @brevosend.com; replies still reach us.
          replyTo: this.sender,
          to: [{ email: to }],
          subject,
          htmlContent: html,
          textContent: [text, ...actions.map((a) => `${a.label}: ${a.link}`), ...(opts.footer ? [opts.footer.text, ...footerLinks.map((a) => `${a.label}: ${a.link}`)] : [])].join('\n\n'),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      // 401 with "unrecognised IP" means the server's IP needs adding under Brevo > Security > Authorised IPs.
      if (!res.ok) this.log.warn(`Brevo ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return res.ok ? 'sent' : 'failed';
    } catch (e) {
      // Email is best-effort; the in-app notification is the record.
      this.log.warn(`Email failed: ${errMsg(e)}`);
      return (e as Error)?.name === 'TimeoutError' ? 'unknown' : 'failed';
    }
  }
}
