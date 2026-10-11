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

  async send(to: string, subject: string, text: string, action?: { label: string; href: string }) {
    const link = action ? (action.href.startsWith('http') ? action.href : `${this.appUrl}${action.href}`) : undefined;
    const html = `<div style="font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;color:#0f172a;max-width:520px">
<p style="font-weight:700;font-size:18px">Stake-Sync</p>
${text.split('\n\n').map((p) => `<p>${esc(p)}</p>`).join('')}
${link && action ? `<p><a href="${esc(link)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">${esc(action.label)}</a></p>` : ''}
<p style="color:#64748b;font-size:13px">You can change which emails you get in Settings → Notifications.</p></div>`;

    if (!this.key) {
      // Links can carry one-time tokens; the server log only gets where they point, never the token.
      this.log.log(`[dev email] to=${to} subject="${subject}"${link ? ` link=${link.split('?')[0]}` : ''}`);
      if (process.env.NODE_ENV !== 'production' && link) console.log(`[dev email link] ${link}`);
      return;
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
          textContent: link ? `${text}\n\n${action!.label}: ${link}` : text,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      // 401 with "unrecognised IP" means the server's IP needs adding under Brevo > Security > Authorised IPs.
      if (!res.ok) this.log.warn(`Brevo ${res.status}: ${(await res.text()).slice(0, 200)}`);
    } catch (e) {
      // Email is best-effort; the in-app notification is the record.
      this.log.warn(`Email failed: ${errMsg(e)}`);
    }
  }
}
