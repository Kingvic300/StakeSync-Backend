import { describe, expect, it } from 'vitest';
import { emailProblem } from './email-policy.js';

describe('emailProblem', () => {
  it('accepts ordinary inboxes', () => {
    for (const e of ['ada@gmail.com', 'ada@outlook.com', 'ada@proton.me', 'ada@icloud.com', 'ada@privaterelay.appleid.com', 'ada@company.ng']) expect(emailProblem(e)).toBeNull();
  });

  it('rejects reserved domains that never receive mail', () => {
    for (const e of ['nobody-probe@example.com', 'a@mail.example.org', 'a@example.net', 'a@site.test', 'a@host.invalid', 'a@localhost']) expect(emailProblem(e)).toMatch(/can’t receive mail/);
  });

  it('rejects temporary inboxes', () => {
    for (const e of ['a@mailinator.com', 'a@yopmail.com', 'a@10minutemail.com', 'a@guerrillamail.com', 'a@temp-mail.org', 'a@sub.mailinator.com']) expect(emailProblem(e)).toMatch(/Temporary/);
  });
});
