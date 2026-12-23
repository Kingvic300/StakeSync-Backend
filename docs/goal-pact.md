# Goal Pact

A free goal with email check-ins until a deadline, and up to two accountability partners. Separate from challenges: no credits, no penalties, no effect on the commitment score. Code: `src/modules/pacts`.

## How it runs

- `PactJobsService.run` runs every minute when `SCHEDULED_JOBS` is on. Its `tick(now)` takes the time as an argument, which is how the tests simulate weeks.
- Order: expire invites, open due check-ins, remind (24h), mark missed (48h, pause after 3 in a row), finish, send emails.
- The 24h and 48h clocks start when the check-in email was sent, not when it was due.
- After an outage only the newest due check-in goes out.
- Emails are queued in `pact_emails` in the same transaction as the change they report. `unique_key` stops a second copy. A failed send is retried; one that may have gone out is never repeated.
- Links: the token is an HMAC of the row id with `ENCRYPTION_KEY`; only its SHA-256 is stored. **Changing `ENCRYPTION_KEY` breaks every open pact link.**
- Opening a link never saves. Only the `POST /api/pact-links/...` routes do.

## Rules worth knowing

- Check-in emails ignore the general "email off" setting. The create screen says so.
- The reason is private to the owner.
- An expired or removed partner can be invited again. One who declined or left can't.
- While a pact is paused partners get no emails.
- Closing an account deletes its pacts and anonymises its place on other people's.

## Measures

No analytics tool is used. Run these against the database. Never add goal text or notes to a report.

```sql
-- Pacts created, and the share with at least one partner invited
SELECT count(*) AS pacts,
       round(100.0 * count(*) FILTER (WHERE EXISTS (SELECT 1 FROM pact_partners x WHERE x.pact_id = p.id)) / nullif(count(*), 0), 1) AS pct_with_partner
FROM pacts p;

-- Invites accepted / sent (people who later left or were removed after accepting can't be told apart from removed invites)
SELECT count(*) AS invited, count(*) FILTER (WHERE status IN ('accepted', 'left')) AS accepted FROM pact_partners;

-- Answered / sent by check-in number. KEY METRIC: number 4
WITH n AS (
  SELECT c.status, row_number() OVER (PARTITION BY c.pact_id ORDER BY c.due_at) AS number
  FROM pact_check_ins c
  WHERE EXISTS (SELECT 1 FROM pact_emails e WHERE e.check_in_id = c.id AND e.type IN ('check_in', 'final') AND e.status = 'sent')
)
SELECT number, count(*) AS sent, count(*) FILTER (WHERE status = 'answered') AS answered,
       round(100.0 * count(*) FILTER (WHERE status = 'answered') / count(*), 1) AS pct
FROM n GROUP BY number ORDER BY number;

-- Answers that came after a reminder, and after a missed alert to partners
SELECT count(DISTINCT c.id) FILTER (WHERE e.type = 'reminder') AS after_reminder,
       count(DISTINCT c.id) FILTER (WHERE e.type = 'missed') AS after_missed_alert
FROM pact_check_ins c JOIN pact_emails e ON e.check_in_id = c.id AND e.status = 'sent' AND e.sent_at < c.answered_at
WHERE c.status = 'answered';

-- Completed / reached the deadline
SELECT count(*) FILTER (WHERE status = 'completed') AS completed, count(*) AS reached_deadline
FROM pacts WHERE status IN ('completed', 'ended');

-- Partners who created an account after being invited
SELECT count(DISTINCT x.email) FROM pact_partners x JOIN users u ON lower(u.email) = x.email AND u.created_at > x.invited_at;

-- Owners who joined a challenge after starting a pact
SELECT count(DISTINCT p.owner_id) FROM pacts p JOIN participants j ON j.user_id = p.owner_id AND j.created_at > p.created_at;
```
