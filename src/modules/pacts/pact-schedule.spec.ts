import { addMonths, daysLeft, deadlineRange, latestDue, nextAfter, occurrences } from './pact-schedule.js';

const pact = (p: object = {}) => ({ startsOn: '2027-01-01', deadline: '2027-03-31', rhythm: 'weekly' as const, timezone: 'Africa/Lagos', ...p });
const days = (p: Parameters<typeof occurrences>[0]) => occurrences(p).map((o) => o.dueAt.toISOString().slice(0, 10));

describe('pact schedule', () => {
  it('sends at 9:00 am in the owner’s timezone, across daylight saving', () => {
    expect(occurrences(pact())[0].dueAt.toISOString()).toBe('2027-01-08T08:00:00.000Z');
    const ny = occurrences(pact({ timezone: 'America/New_York' })).map((o) => o.dueAt.toISOString());
    expect(ny).toContain('2027-03-12T14:00:00.000Z'); // EST
    expect(ny).toContain('2027-03-19T13:00:00.000Z'); // EDT
  });

  it('ends with one final check-in on the deadline and skips regular ones in the 3 days before it', () => {
    const all = occurrences(pact({ deadline: '2027-01-29' }));
    expect(all.map((o) => o.isFinal)).toEqual([false, false, false, true]);
    // Jan 22 is 3 days before the 25th, so it's skipped; it's 4 days before the 26th, so it stays.
    expect(days(pact({ deadline: '2027-01-25' }))).toEqual(['2027-01-08', '2027-01-15', '2027-01-25']);
    expect(days(pact({ deadline: '2027-01-26' }))).toEqual(['2027-01-08', '2027-01-15', '2027-01-22', '2027-01-26']);
    expect(days(pact({ deadline: '2027-01-08' }))).toEqual(['2027-01-08']);
  });

  it('uses the last day of shorter months, then goes back to the original day', () => {
    expect(days(pact({ startsOn: '2027-01-31', deadline: '2027-06-15', rhythm: 'monthly' }))).toEqual(['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31', '2027-06-15']);
    expect(addMonths('2028-01-30', 1)).toBe('2028-02-29');
    expect(addMonths('2026-12-31', 2)).toBe('2027-02-28');
  });

  it('wants a deadline a week and one full period away', () => {
    const now = new Date('2027-01-31T10:00:00Z');
    expect(deadlineRange('weekly', 'UTC', now).min).toBe('2027-02-07');
    expect(deadlineRange('biweekly', 'UTC', now).min).toBe('2027-02-14');
    expect(deadlineRange('monthly', 'UTC', now).min).toBe('2027-02-28');
    // Already the next day in Auckland.
    expect(deadlineRange('weekly', 'Pacific/Auckland', new Date('2027-01-31T20:00:00Z')).min).toBe('2027-02-08');
  });

  it('finds the next check-in, and only the newest after an outage', () => {
    expect(nextAfter(pact(), new Date('2027-01-08T08:00:00Z'))?.dueAt.toISOString()).toBe('2027-01-15T08:00:00.000Z');
    expect(nextAfter(pact(), new Date('2027-03-31T08:00:00Z'))).toBeNull();
    expect(latestDue(pact(), new Date('2027-01-25T00:00:00Z'))?.dueAt.toISOString()).toBe('2027-01-22T08:00:00.000Z');
    expect(latestDue(pact(), new Date('2027-01-05T00:00:00Z'))).toBeNull();
  });

  it('counts days left in the owner’s timezone', () => {
    expect(daysLeft(pact(), new Date('2027-03-30T23:30:00Z'))).toBe(0);
    expect(daysLeft(pact(), new Date('2027-03-30T22:30:00Z'))).toBe(1);
  });
});
