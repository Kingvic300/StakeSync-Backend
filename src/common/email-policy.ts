import MailChecker from 'mailchecker';
import { AppError } from './errors.js';

/**
 * Domains that can never receive mail (RFC 2606 / 6761): example.com and friends, plus the
 * reserved test TLDs. Any subdomain of these is caught too.
 */
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org', 'localhost'];
const RESERVED_TLDS = ['test', 'example', 'invalid', 'localhost', 'local'];

/** Why an email can't be used to open an account, or null when it's fine. */
export function emailProblem(email: string): string | null {
  const domain = email.trim().toLowerCase().split('@').pop() ?? '';
  if (!domain) return 'Enter a full email address.';
  const reserved = RESERVED_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`)) || RESERVED_TLDS.includes(domain.split('.').pop() ?? '');
  if (reserved) return 'That email address can’t receive mail. Use your own email.';
  // MailChecker's list covers temporary inboxes (Mailinator, 10 Minute Mail, YOPmail, ...) and
  // throwaway forwarders, which would let one person open many accounts.
  if (!MailChecker.isValid(email.trim())) return 'Temporary or throwaway email addresses can’t be used. Use an email you keep.';
  return null;
}

export function assertAllowedEmail(email: string) {
  const problem = emailProblem(email);
  if (problem) throw new AppError('email_not_allowed', problem);
}
