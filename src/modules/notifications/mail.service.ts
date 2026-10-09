import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { errMsg } from '../../common/errors.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Email through Resend (free tier: 3,000 emails a month). Without a key, emails are logged in development. */
@Injectable()
export class MailService {
  private readonly log = new Logger('Mail');
  private readonly key?: string;
  private readonly from: string;
  private readonly appUrl: string;

  constructor(config: ConfigService) {
    this.key = config.get('mail.resendKey');
    this.from = config.get('mail.from') ?? 'Stake-Sync <hello@stakesync.app>';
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
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: this.from, to, subject, text: link ? `${text}\n\n${action!.label}: ${link}` : text, html }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) this.log.warn(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
    } catch (e) {
      // Email is best-effort; the in-app notification is the record.
      this.log.warn(`Email failed: ${errMsg(e)}`);
    }
  }
}
