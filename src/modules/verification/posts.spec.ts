import { describe, expect, it } from 'vitest';
import { sanitizeVerificationConfig } from '../challenges/verification-config.js';
import { hasTag, parsePostUrl, saysDay } from './clients/posts.js';

describe('post links', () => {
  it('reads the platform and IDs from share links', () => {
    expect(parsePostUrl('https://x.com/Ada_Codes/status/1585341984679469056?s=20')).toEqual({ platform: 'x', id: '1585341984679469056', handle: 'ada_codes' });
    expect(parsePostUrl('https://twitter.com/jack/status/20')).toMatchObject({ platform: 'x', id: '20' });
    expect(parsePostUrl('https://www.linkedin.com/posts/mara-green42_100daysofcode-activity-6961478460645027840-f-UO')).toEqual({ platform: 'linkedin', id: '6961478460645027840', kind: 'activity' });
    expect(parsePostUrl('https://www.linkedin.com/posts/victor-oladimeji-a5a68428b_most-of-us-ugcPost-7523816416664530944-w_3F/?utm_source=social_share_send')).toEqual({
      platform: 'linkedin',
      id: '7523816416664530944',
      kind: 'ugcPost',
    });
    expect(parsePostUrl('https://www.linkedin.com/feed/update/urn:li:share:7523816416664530944/')).toMatchObject({ kind: 'share' });
    expect(parsePostUrl('https://www.linkedin.com/feed/update/urn:li:activity:6961478460645027840/')).toMatchObject({ platform: 'linkedin', id: '6961478460645027840' });
    expect(parsePostUrl('https://bsky.app/profile/ada.bsky.social/post/3mxyzdzx2dc2t')).toEqual({ platform: 'bluesky', id: '3mxyzdzx2dc2t', handle: 'ada.bsky.social' });
    expect(parsePostUrl('https://www.tiktok.com/@scout2015/video/6718335390845095173')).toMatchObject({ platform: 'tiktok', handle: 'scout2015' });
  });

  it('rejects anything that isn’t a post link', () => {
    for (const bad of ['not a link', 'https://example.com/x/status/1', 'https://x.com/jack', 'https://www.instagram.com/p/abc/', 'https://www.linkedin.com/in/someone']) {
      expect(() => parsePostUrl(bad)).toThrow();
    }
  });

  it('finds the tag with or without the #, in any case', () => {
    expect(hasTag('Day 5 of #100daysofcode', '#100DaysOfCode')).toBe(true);
    expect(hasTag('day 5 of 100DaysOfCode', '#100DaysOfCode')).toBe(true);
    expect(hasTag('Day 5 of coding', '#100DaysOfCode')).toBe(false);
  });

  it('finds the day number in the usual ways, and only that number', () => {
    for (const t of ['Day 12 of #100DaysOfCode', 'day 12/100', 'D12 done', '#Day12', 'Day #12']) expect(saysDay(t, 12)).toBe(true);
    for (const t of ['Day 112', 'Day 1', 'Today 12 things', 'Day 120']) expect(saysDay(t, 12)).toBe(false);
  });

  it('keeps post settings within limits', () => {
    expect(sanitizeVerificationConfig({ post: {} }).post).toEqual({ platforms: ['x', 'linkedin', 'bluesky', 'tiktok'] });
    expect(sanitizeVerificationConfig({ post: { platforms: ['x', 'x', 'linkedin'], tag: ' #100DaysOfCode ', dayNumber: true } }).post).toEqual({ platforms: ['x', 'linkedin'], tag: '#100DaysOfCode', dayNumber: true });
    expect(() => sanitizeVerificationConfig({ post: { platforms: ['instagram'] } })).toThrow();
    expect(() => sanitizeVerificationConfig({ post: { platforms: [] } })).toThrow();
    expect(() => sanitizeVerificationConfig({ post: { tag: 'x' } })).toThrow();
  });
});
