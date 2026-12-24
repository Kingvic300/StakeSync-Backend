import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter.js';
import { AppThrottlerGuard } from '../src/common/guards/throttler.guard.js';
import { LogsService } from '../src/core/logs/logs.service.js';
import { GoalPacts1796600000000 } from '../src/database/migrations/1796600000000-GoalPacts.js';
import { PactGoalLength1796700000000 } from '../src/database/migrations/1796700000000-PactGoalLength.js';
import { MailService, type MailAction, type MailOptions, type MailResult } from '../src/modules/notifications/mail.service.js';
import { PactEmailsService } from '../src/modules/pacts/pact-emails.service.js';
import { PactJobsService } from '../src/modules/pacts/pact-jobs.service.js';
import { PactLinksService } from '../src/modules/pacts/pact-links.service.js';
import { PactsService } from '../src/modules/pacts/pacts.service.js';

// Needs a throwaway Postgres: DATABASE_URL=postgresql://... npm run test:e2e
const run = process.env.DATABASE_URL ? describe : describe.skip;

interface Sent {
  to: string;
  subject: string;
  text: string;
  actions: MailAction[];
  footer?: MailOptions['footer'];
}

const HOUR = 3600_000;
const TABLES = ['pacts', 'pact_partners', 'pact_check_ins', 'pact_reactions', 'pact_emails', 'pact_invite_blocks'];

run('Goal Pact (e2e)', () => {
  let app: INestApplication<App>;
  let http: ReturnType<INestApplication<App>['getHttpServer']>;
  let db: DataSource;
  let pacts: PactsService;
  let links: PactLinksService;
  let jobs: PactJobsService;
  const sent: Sent[] = [];
  let mailResult: MailResult = 'sent';
  const stamp = Date.now();
  let n = 0;

  const mail = {
    send: async (to: string, subject: string, text: string, action?: MailAction | MailAction[], opts: MailOptions = {}): Promise<MailResult> => {
      if (mailResult !== 'failed') sent.push({ to, subject, text, actions: action ? [action].flat() : [], footer: opts.footer });
      return mailResult;
    },
  };

  /** A fresh signed-up person with a confirmed email. */
  async function person(name: string, verified = true) {
    const email = `${name.toLowerCase()}${stamp}-${++n}@e2e.usestakesync.xyz`;
    const r = await request(http).post('/api/auth/signup').send({ name, email, password: 'correct horse battery', acceptTerms: true }).expect(201);
    if (verified) await db.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [r.body.user.id]);
    return { id: r.body.user.id as string, handle: r.body.user.handle as string, email, auth: { Authorization: `Bearer ${r.body.accessToken}` } };
  }
  const address = (name: string) => `${name}${stamp}-${++n}@partners.usestakesync.xyz`;
  const token = (href: string) => new URL(href, 'https://app.test').searchParams.get('token')!;
  const to = (email: string) => sent.filter((m) => m.to === email);
  const last = (email: string) => to(email).at(-1)!;
  const subjects = (email: string) => to(email).map((m) => m.subject);
  const count = async (sql: string, args: unknown[] = []) => Number((await db.query<{ n: string }[]>(`SELECT count(*) AS n FROM ${sql}`, args))[0].n);
  const inDays = (d: number) => new Date(Date.now() + d * 24 * HOUR).toISOString().slice(0, 10);
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(ok()).toBe(true);
  };
  const body = (extra: object = {}) => ({ goal: 'solve one LeetCode problem a day', rhythm: 'weekly', deadline: inDays(60), timezone: 'Africa/Lagos', ...extra });

  // Simulated clock: a pact made on Jan 1, 2027 in Lagos. 9:00 am there is 08:00 UTC.
  const START = new Date('2027-01-01T10:00:00Z');
  const at = (iso: string) => new Date(iso);
  const after = (d: Date, hours: number, minutes = 0) => new Date(d.getTime() + hours * HOUR + minutes * 60_000);
  async function simulated(name: string, partnerCount: number, extra: object = {}) {
    const owner = await person(name);
    const emails = Array.from({ length: partnerCount }, () => address('partner'));
    const p = await pacts.create(owner.id, { goal: 'solve one LeetCode problem a day', rhythm: 'weekly', deadline: '2027-03-31', timezone: 'Africa/Lagos', partners: emails, ...extra }, START);
    await jobs.tick(START);
    const partners = [];
    for (const email of emails) {
      const t = token(last(email).actions[0].href);
      await links.accept(t, 'Tunde', START);
      partners.push({ email, token: t });
    }
    return { owner, id: p.id, partners };
  }

  beforeAll(async () => {
    Object.assign(process.env, { CHAIN_WORKERS: 'false' });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue(mail)
      .compile();
    // Many sign-ups come from one address here; the limits have their own suite.
    vi.spyOn(AppThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter(app.get(LogsService)));
    await app.init();
    http = app.getHttpServer();
    db = app.get(DataSource);
    pacts = app.get(PactsService);
    links = app.get(PactLinksService);
    jobs = app.get(PactJobsService);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  beforeEach(() => {
    mailResult = 'sent';
  });

  it('step 1: the migration can be undone and run again', async () => {
    const m = new GoalPacts1796600000000();
    const q = db.createQueryRunner();
    const existing = () => count(`information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)`, [TABLES]);
    expect(await existing()).toBe(TABLES.length);
    await m.down(q);
    expect(await existing()).toBe(0);
    await m.up(q);
    await new PactGoalLength1796700000000().up(q);
    expect(await existing()).toBe(TABLES.length);
    await q.release();
  });

  describe('step 2: a person’s own pacts', () => {
    it('creates, lists, edits and cancels', async () => {
      const ada = await person('Ada');
      const made = await request(http).post('/api/pacts').set(ada.auth).send(body({ reason: 'A new job' })).expect(201);
      expect(made.body).toMatchObject({ status: 'active', goal: 'solve one LeetCode problem a day', reason: 'A new job', showOnProfile: false, canEdit: true, partners: [], checkIns: [] });
      expect((await request(http).get('/api/pacts').set(ada.auth).expect(200)).body).toHaveLength(1);
      const id = made.body.id as string;
      const edited = await request(http).patch(`/api/pacts/${id}`).set(ada.auth).send({ goal: 'read daily', rhythm: 'monthly' }).expect(200);
      expect(edited.body).toMatchObject({ goal: 'read daily', rhythm: 'monthly', reason: 'A new job' });
      expect(Date.parse(edited.body.nextCheckInAt)).toBeGreaterThan(Date.now() + 26 * 24 * HOUR);
      expect((await request(http).post(`/api/pacts/${id}/cancel`).set(ada.auth).expect(200)).body).toMatchObject({ status: 'cancelled', nextCheckInAt: null });
      await request(http).patch(`/api/pacts/${id}`).set(ada.auth).send({ goal: 'x' }).expect(409);
    });

    it('hides a pact from everyone else', async () => {
      const [ada, eve] = [await person('Ada'), await person('Eve')];
      const { id } = (await request(http).post('/api/pacts').set(ada.auth).send(body()).expect(201)).body;
      await request(http).get(`/api/pacts/${id}`).expect(401);
      await request(http).get(`/api/pacts/${id}`).set(eve.auth).expect(404);
      await request(http).patch(`/api/pacts/${id}`).set(eve.auth).send({ goal: 'x' }).expect(404);
      await request(http).post(`/api/pacts/${id}/cancel`).set(eve.auth).expect(404);
      await request(http).post(`/api/pacts/${id}/partners`).set(eve.auth).send({ email: address('x') }).expect(404);
      expect((await request(http).get('/api/pacts').set(eve.auth).expect(200)).body).toEqual([]);
    });

    it('checks the goal, deadline, timezone, email and the limit of 3', async () => {
      const ada = await person('Ada');
      const post = (b: object) => request(http).post('/api/pacts').set(ada.auth).send(b);
      await post(body({ goal: 'x'.repeat(2001) })).expect(400);
      expect((await post(body({ goal: '   ' })).expect(400)).body.code).toBe('goal_required');
      expect((await post(body({ deadline: inDays(5) })).expect(400)).body.code).toBe('deadline_too_soon');
      expect((await post(body({ deadline: inDays(20), rhythm: 'monthly' })).expect(400)).body.code).toBe('deadline_too_soon');
      await post(body({ deadline: '2027-02-31' })).expect(400);
      expect((await post(body({ timezone: 'Mars/Base' })).expect(400)).body.code).toBe('invalid_timezone');
      // Two at once can't slip past the limit.
      await post(body({ goal: 'x'.repeat(2000) })).expect(201);
      await post(body()).expect(201);
      expect((await Promise.all([post(body()), post(body())])).map((r) => r.status).sort()).toEqual([201, 409]);
      const unverified = await person('New', false);
      expect((await request(http).post('/api/pacts').set(unverified.auth).send(body()).expect(403)).body.code).toBe('email_unverified');
    });

    it('previews the check-in dates', async () => {
      const ada = await person('Ada');
      const r = await request(http).get('/api/pacts/preview').query({ rhythm: 'weekly', timezone: 'Africa/Lagos', deadline: inDays(30) }).set(ada.auth).expect(200);
      expect(r.body.dates.at(-1).isFinal).toBe(true);
      expect(r.body.dates.length).toBeGreaterThanOrEqual(4);
    });
  });

  describe('step 3: partners', () => {
    it('lets someone with no account accept and leave from the email', async () => {
      const ada = await person('Ada');
      const tunde = address('tunde');
      const { id } = (await request(http).post('/api/pacts').set(ada.auth).send(body({ partners: [tunde.toUpperCase()], reason: 'SECRET-REASON' })).expect(201)).body;
      await until(() => to(tunde).length === 1);
      expect(last(tunde).subject).toBe('Ada wants you to keep them accountable');
      const t = token(last(tunde).actions[0].href);
      const seen = await request(http).get('/api/pact-links/partner').query({ token: t }).expect(200);
      expect(seen.body).toMatchObject({ status: 'invited', ownerName: 'Ada', goal: 'solve one LeetCode problem a day' });
      expect(JSON.stringify(seen.body)).not.toContain('SECRET-REASON');
      // Opening it changed nothing.
      expect((await request(http).get(`/api/pacts/${id}`).set(ada.auth)).body.partners[0].status).toBe('invited');
      expect((await request(http).post('/api/pact-links/partner/accept').send({ token: t, name: 'Tunde' }).expect(200)).body).toMatchObject({ status: 'accepted', checkIns: [] });
      await request(http).post('/api/pact-links/partner/leave').send({ token: t }).expect(204);
      expect((await request(http).get('/api/pact-links/partner').query({ token: t }).expect(410)).body.code).toBe('link_closed');
      // They walked away, so they can't be asked again; someone else can take the place.
      expect((await request(http).post(`/api/pacts/${id}/partners`).set(ada.auth).send({ email: tunde }).expect(409)).body.code).toBe('already_declined');
      await request(http).post(`/api/pacts/${id}/partners`).set(ada.auth).send({ email: address('new') }).expect(201);
      // Only the token's hash is stored.
      expect(await count('pact_partners WHERE token_hash = $1', [t])).toBe(0);
    });

    it('declines, blocks, and refuses the owner, repeats and a third partner', async () => {
      const ada = await person('Ada');
      const [a, b] = [address('a'), address('b')];
      const { id } = (await request(http).post('/api/pacts').set(ada.auth).send(body({ partners: [a, b] })).expect(201)).body;
      const add = (email: string) => request(http).post(`/api/pacts/${id}/partners`).set(ada.auth).send({ email });
      expect((await add(a).expect(409)).body.code).toBe('already_invited');
      expect((await add(address('c')).expect(409)).body.code).toBe('partners_full');
      expect((await add(ada.email).expect(400)).body.code).toBe('own_email');
      await until(() => to(a).length === 1 && to(b).length === 1);
      await request(http).post('/api/pact-links/partner/decline').send({ token: token(last(a).actions[0].href) }).expect(200);
      await request(http).post('/api/pact-links/partner/block').send({ token: token(last(b).footer!.links![0].href) }).expect(204);
      const eve = await person('Eve');
      expect((await request(http).post('/api/pacts').set(eve.auth).send(body({ partners: [b] })).expect(400)).body.code).toBe('invite_blocked');
      // Refused as a whole: no pact without the partner they asked for.
      expect(await count('pacts WHERE owner_id = $1', [eve.id])).toBe(0);
    });

    it('expires invites after 14 days, closes links on removal, and caps invites at 10 a day', async () => {
      const ada = await person('Ada');
      const p = await pacts.create(ada.id, { goal: 'g', rhythm: 'weekly', deadline: '2027-06-01', timezone: 'UTC', partners: [address('a')] }, START);
      await jobs.tick(START);
      await jobs.tick(after(START, 14 * 24, 1));
      expect((await pacts.get(ada.id, p.id)).partners[0].status).toBe('expired');
      const later = after(START, 20 * 24);
      for (let i = 0; i < 10; i++) {
        const got = await pacts.addPartner(ada.id, p.id, address('spam'), later);
        await pacts.removePartner(ada.id, p.id, got.partners.at(-1)!.id);
      }
      await expect(pacts.addPartner(ada.id, p.id, address('spam'), later)).rejects.toMatchObject({ code: 'invite_limit' });
      const { partners, owner, id } = await simulated('Bola', 1);
      await pacts.removePartner(owner.id, id, (await pacts.get(owner.id, id)).partners[0].id);
      await expect(links.partner(partners[0].token)).rejects.toMatchObject({ code: 'link_closed' });
    });
  });

  describe('step 4: the check-in schedule', () => {
    it('sends at 9:00 am in the owner’s timezone, once, however often the job runs', async () => {
      const { owner } = await simulated('Ada', 0);
      await jobs.tick(at('2027-01-08T07:59:00Z'));
      expect(to(owner.email).filter((m) => m.subject === 'How’s your goal going?')).toHaveLength(0);
      await Promise.all([jobs.tick(at('2027-01-08T08:00:00Z')), jobs.tick(at('2027-01-08T08:00:00Z'))]);
      await jobs.tick(at('2027-01-08T08:01:00Z'));
      expect(to(owner.email).filter((m) => m.subject === 'How’s your goal going?')).toHaveLength(1);
      expect(last(owner.email).actions.map((a) => a.label)).toEqual(['Yes', 'Partly', 'No']);
    });

    it('retries a failed email, and starts the clocks only when it goes out', async () => {
      const { owner, id } = await simulated('Ada', 0);
      mailResult = 'failed';
      const due = at('2027-01-08T08:00:00Z');
      await jobs.tick(due);
      await jobs.tick(after(due, 49));
      expect((await pacts.get(owner.id, id)).checkIns[0].status).toBe('waiting');
      mailResult = 'sent';
      await jobs.tick(after(due, 53));
      expect(subjects(owner.email)).toContain('How’s your goal going?');
      await jobs.tick(after(due, 54));
      expect(subjects(owner.email)).not.toContain('Still waiting on your check-in');
      await jobs.tick(after(due, 78));
      expect(last(owner.email).subject).toBe('Still waiting on your check-in');
    });

    it('sends only the newest check-in after an outage', async () => {
      const { owner, id } = await simulated('Ada', 0);
      await jobs.tick(at('2027-01-25T00:00:00Z'));
      const p = await pacts.get(owner.id, id);
      expect(p.checkIns.map((c) => c.dueAt)).toEqual(['2027-01-22T08:00:00.000Z']);
      expect(p.nextCheckInAt).toBe('2027-01-29T08:00:00.000Z');
    });
  });

  describe('step 5: answering', () => {
    it('saves nothing on opening the link; Submit saves and emails partners', async () => {
      const { owner, id, partners } = await simulated('Ada', 2);
      const due = at('2027-01-08T08:00:00Z');
      await jobs.tick(due);
      const t = token(last(owner.email).actions[0].href);
      const before = await db.query('SELECT * FROM pact_check_ins WHERE pact_id = $1', [id]);
      expect((await request(http).get('/api/pact-links/check-in').query({ token: t }).expect(200)).body).toMatchObject({ status: 'waiting', partners: 2 });
      expect(await db.query('SELECT * FROM pact_check_ins WHERE pact_id = $1', [id])).toEqual(before);

      await request(http).post('/api/pact-links/check-in').send({ token: t, answer: 'maybe' }).expect(400);
      const answered = await request(http).post('/api/pact-links/check-in').send({ token: t, answer: 'partly', note: '<b>4 of 7</b>' }).expect(200);
      expect(answered.body).toMatchObject({ status: 'answered', answer: 'partly' });
      expect((await request(http).post('/api/pact-links/check-in').send({ token: t, answer: 'yes' }).expect(409)).body.code).toBe('already_answered');
      await until(() => partners.every((p) => last(p.email).subject === 'Ada checked in: Partly'));
      expect(last(partners[0].email).text).toContain('<b>4 of 7</b>');
      expect(last(partners[0].email).actions.map((a) => a.label)).toEqual(['Cheer', 'Nudge']);
      // The token is nowhere in the database.
      expect(await count('pact_check_ins WHERE token_hash = $1', [t])).toBe(0);
    });

    it('takes a late answer until the next check-in goes out', async () => {
      const { owner, id, partners } = await simulated('Ada', 1);
      const due = at('2027-01-08T08:00:00Z');
      await jobs.tick(due);
      const t = token(last(owner.email).actions[0].href);
      await jobs.tick(after(due, 48));
      expect((await pacts.get(owner.id, id)).checkIns[0].status).toBe('missed');
      await links.answer(t, 'yes', undefined, after(due, 60));
      expect((await pacts.get(owner.id, id)).checkIns[0]).toMatchObject({ status: 'answered', isLate: true });
      await jobs.tick(after(due, 60));
      expect(last(partners[0].email).subject).toBe('Ada checked in: Yes');

      await jobs.tick(at('2027-01-15T08:00:00Z'));
      await expect(links.checkIn(t)).rejects.toMatchObject({ code: 'link_closed' });
      await expect(links.answer('f'.repeat(64), 'yes')).rejects.toMatchObject({ code: 'link_closed' });
    });

    it('shows a partner only what happened after they accepted', async () => {
      const { owner, id } = await simulated('Ada', 0);
      await jobs.tick(at('2027-01-08T08:00:00Z'));
      await links.answer(token(last(owner.email).actions[0].href), 'no', 'PRIVATE-BEFORE', at('2027-01-08T09:00:00Z'));
      const email = address('late');
      await pacts.addPartner(owner.id, id, email, at('2027-01-10T08:00:00Z'));
      await jobs.tick(at('2027-01-10T08:00:00Z'));
      const t = token(last(email).actions[0].href);
      await links.accept(t, 'Zainab', at('2027-01-10T09:00:00Z'));
      await jobs.tick(at('2027-01-15T08:00:00Z'));
      await links.answer(token(last(owner.email).actions[0].href), 'yes', undefined, at('2027-01-15T09:00:00Z'));
      const seen = await links.partner(t);
      expect(JSON.stringify(seen)).not.toContain('PRIVATE-BEFORE');
      expect((seen as { checkIns: object[] }).checkIns).toEqual([expect.objectContaining({ answer: 'yes' })]);
    });

    it('emails partners the old and new details after an edit, but not about the private reason', async () => {
      const { owner, id, partners } = await simulated('Ada', 1);
      const now = after(START, 24);
      await pacts.update(owner.id, id, { reason: 'just for me' }, now);
      await jobs.tick(now);
      expect(subjects(partners[0].email)).not.toContain('Ada updated their goal');
      await pacts.update(owner.id, id, { goal: 'solve two a day', rhythm: 'biweekly' }, now);
      await jobs.tick(now);
      expect(last(partners[0].email).subject).toBe('Ada updated their goal');
      expect(last(partners[0].email).text).toMatch(/one LeetCode problem.*every week[\s\S]*solve two a day.*every two weeks/);
      expect((await pacts.get(owner.id, id)).nextCheckInAt).toBe('2027-01-15T08:00:00.000Z');
    });
  });

  describe('step 6: reminders, missed alerts and pausing', () => {
    it('reminds at 24 hours and tells partners at 48', async () => {
      const { owner, partners } = await simulated('Ada', 1);
      const due = at('2027-01-08T08:00:00Z');
      await jobs.tick(due);
      await jobs.tick(after(due, 23, 59));
      expect(last(owner.email).subject).toBe('How’s your goal going?');
      await jobs.tick(after(due, 24));
      await jobs.tick(after(due, 24, 1));
      expect(subjects(owner.email).filter((s) => s === 'Still waiting on your check-in')).toHaveLength(1);
      expect(last(owner.email).text).toContain('we’ll let your partners know');
      await jobs.tick(after(due, 47, 59));
      expect(subjects(partners[0].email)).not.toContain('Ada missed a check-in');
      await jobs.tick(after(due, 48));
      await jobs.tick(after(due, 48, 1));
      expect(subjects(partners[0].email).filter((s) => s === 'Ada missed a check-in')).toHaveLength(1);
    });

    it('sends no reminder once answered, and leaves the warning out when nobody is watching', async () => {
      const { owner } = await simulated('Ada', 0);
      const due = at('2027-01-08T08:00:00Z');
      await jobs.tick(due);
      await jobs.tick(after(due, 24));
      expect(last(owner.email).text).not.toContain('partners');
      await jobs.tick(at('2027-01-15T08:00:00Z'));
      await links.answer(token(last(owner.email).actions[0].href), 'yes', undefined, at('2027-01-15T09:00:00Z'));
      const total = to(owner.email).length;
      await jobs.tick(at('2027-01-17T09:00:00Z'));
      expect(to(owner.email)).toHaveLength(total);
    });

    it('pauses after 3 misses in a row, and counts afresh after resuming', async () => {
      const { owner, id, partners } = await simulated('Ada', 1);
      for (const day of ['08', '15', '22']) {
        await jobs.tick(at(`2027-01-${day}T08:00:00Z`));
        await jobs.tick(after(at(`2027-01-${day}T08:00:00Z`), 48));
      }
      expect(await pacts.get(owner.id, id)).toMatchObject({ status: 'paused', nextCheckInAt: null });
      expect(last(owner.email)).toMatchObject({ subject: 'Your goal is paused', actions: [{ label: 'Resume', href: `/pacts/${id}` }] });
      const quiet = [to(owner.email).length, to(partners[0].email).length];
      await jobs.tick(at('2027-01-29T08:00:00Z'));
      expect([to(owner.email).length, to(partners[0].email).length]).toEqual(quiet);

      await pacts.resume(owner.id, id, at('2027-02-01T08:00:00Z'));
      await jobs.tick(at('2027-02-05T08:00:00Z'));
      await jobs.tick(at('2027-02-07T08:00:00Z'));
      expect((await pacts.get(owner.id, id)).status).toBe('active');
    });

    it('doesn’t count misses broken up by an answer', async () => {
      const { owner, id } = await simulated('Ada', 0);
      for (const day of ['01-08', '01-15', '01-22', '01-29']) {
        const due = at(`2027-${day}T08:00:00Z`);
        await jobs.tick(due);
        if (day === '01-15') await links.answer(token(last(owner.email).actions[0].href), 'no', undefined, due);
        await jobs.tick(after(due, 48));
      }
      expect((await pacts.get(owner.id, id)).status).toBe('active');
    });

    it('ends quietly when still paused at the deadline', async () => {
      const { owner, id, partners } = await simulated('Ada', 1, { deadline: '2027-02-10' });
      for (const day of ['08', '15', '22']) {
        await jobs.tick(at(`2027-01-${day}T08:00:00Z`));
        await jobs.tick(after(at(`2027-01-${day}T08:00:00Z`), 48));
      }
      const quiet = to(partners[0].email).length;
      await jobs.tick(at('2027-02-10T07:59:00Z'));
      expect((await pacts.get(owner.id, id)).status).toBe('paused');
      await jobs.tick(at('2027-02-10T08:00:00Z'));
      expect((await pacts.get(owner.id, id)).status).toBe('ended');
      expect(last(owner.email).subject).toContain('ended without a final answer');
      expect(to(partners[0].email)).toHaveLength(quiet);
    });
  });

  describe('step 7: finishing', () => {
    const FINAL = at('2027-01-20T08:00:00Z');

    it('completes on Yes, and shows it on the profile only when the owner says so', async () => {
      const { owner, id, partners } = await simulated('Ada', 1, { deadline: '2027-01-20' });
      await jobs.tick(FINAL);
      expect(last(owner.email).subject).toBe('Today’s the day. Did you do it?');
      const score = async () => (await db.query<{ score: number }[]>('SELECT score FROM users WHERE id = $1', [owner.id]))[0].score;
      const scoreBefore = await score();
      await links.answer(token(last(owner.email).actions[0].href), 'yes', 'Done!', FINAL);
      await jobs.tick(FINAL);
      expect((await pacts.get(owner.id, id)).status).toBe('completed');
      expect(last(owner.email).subject).toBe('Ada’s goal: completed');
      expect(last(partners[0].email).subject).toBe('Ada’s goal: completed');
      const profile = async () => (await request(http).get(`/api/users/${owner.handle}`).expect(200)).body.pacts;
      expect(await profile()).toEqual([]);
      await request(http).post(`/api/pacts/${id}/profile`).set(owner.auth).send({ show: true }).expect(200);
      expect(await profile()).toEqual([expect.objectContaining({ goal: 'solve one LeetCode problem a day' })]);
      expect(await score()).toBe(scoreBefore);
    });

    it('ends on Partly, and after 7 days without a final answer', async () => {
      const a = await simulated('Ada', 0, { deadline: '2027-01-20' });
      const b = await simulated('Bola', 1, { deadline: '2027-01-20' });
      await jobs.tick(FINAL);
      await links.answer(token(last(a.owner.email).actions[0].href), 'partly', undefined, FINAL);
      expect((await pacts.get(a.owner.id, a.id)).status).toBe('ended');
      await jobs.tick(after(FINAL, 24));
      expect(last(b.owner.email).subject).toBe('Still waiting on your check-in');
      await jobs.tick(after(FINAL, 48));
      expect(last(b.partners[0].email).subject).toBe('Bola missed a check-in');
      await jobs.tick(after(FINAL, 7 * 24 - 1));
      expect((await pacts.get(b.owner.id, b.id)).status).toBe('active');
      await jobs.tick(after(FINAL, 7 * 24));
      expect((await pacts.get(b.owner.id, b.id)).status).toBe('ended');
      expect(last(b.partners[0].email).subject).toContain('ended without a final answer');
    });
  });

  it('lists each pact with its check-ins and how many are still to come', async () => {
    const { owner } = await simulated('Ada', 0, { deadline: '2027-01-20' });
    await jobs.tick(at('2027-01-08T08:00:00Z'));
    const [p] = await pacts.list(owner.id);
    // Jan 8 went out; Jan 15 and the final one on Jan 20 are left.
    expect(p).toMatchObject({ upcoming: 2, checkIns: [{ dueAt: '2027-01-08T08:00:00.000Z', status: 'waiting', answer: null }] });
  });

  it('step 8: a partner can react once per check-in', async () => {
    const { owner, partners } = await simulated('Ada', 1);
    await jobs.tick(at('2027-01-08T08:00:00Z'));
    await links.answer(token(last(owner.email).actions[0].href), 'yes', undefined, at('2027-01-08T09:00:00Z'));
    await jobs.tick(at('2027-01-08T09:00:00Z'));
    const link = new URL(last(partners[0].email).actions[0].href, 'https://app.test');
    const checkInId = link.searchParams.get('checkIn');
    const react = (type: string) => request(http).post('/api/pact-links/partner/react').send({ token: partners[0].token, checkInId, type });
    expect((await react('cheer').expect(200)).body.checkIns[0].reaction).toBe('cheer');
    expect((await react('nudge').expect(409)).body.code).toBe('already_reacted');
    await until(() => last(owner.email).subject === 'Tunde sent you a cheer');
    const other = await simulated('Bola', 1);
    await request(http).post('/api/pact-links/partner/react').send({ token: other.partners[0].token, checkInId, type: 'cheer' }).expect(404);
  });

  it('a send that may have worked isn’t repeated', async () => {
    const { owner } = await simulated('Ada', 0);
    const signUp = to(owner.email).length;
    mailResult = 'unknown';
    await jobs.tick(at('2027-01-08T08:00:00Z'));
    await jobs.tick(at('2027-01-08T09:00:00Z'));
    expect(subjects(owner.email).slice(signUp)).toEqual(['How’s your goal going?']);
    // The server stopped mid-send.
    await db.query(`UPDATE pact_emails SET status = 'sending', sent_at = NULL WHERE recipient = $1`, [owner.email]);
    await app.get(PactEmailsService).flush(at('2027-01-08T10:00:00Z'));
    expect(to(owner.email)).toHaveLength(signUp + 1);
  });

  it('lists every pact for admins only, without private words', async () => {
    const ada = await person('Ada');
    await request(http).get('/api/admin/pacts').set(ada.auth).expect(403);
    await request(http).get('/api/admin/pacts/counts').expect(401);
    const mark = `goal${stamp}`;
    for (const goal of [`${mark} one`, `${mark} two`, `${mark} three`]) await request(http).post('/api/pacts').set(ada.auth).send(body({ goal, reason: 'SECRET-REASON', partners: goal.endsWith('one') ? [address('PRIVATE')] : [] })).expect(201);
    const first = await pacts.adminList({ q: mark, limit: 2 });
    expect(first.items.map((p) => p.goal)).toEqual([`${mark} three`, `${mark} two`]);
    const second = await pacts.adminList({ q: mark, limit: 2, cursor: first.next! });
    expect(second).toMatchObject({ next: null, items: [{ goal: `${mark} one`, invited: 1, partners: 0, owner: { handle: ada.handle }, status: 'active' }] });
    expect(JSON.stringify([first, second])).not.toMatch(/SECRET-REASON|PRIVATE/);
    expect((await pacts.adminList({ q: ada.handle })).items).toHaveLength(3);
    expect((await pacts.adminList({ q: mark, status: 'paused' })).items).toEqual([]);
    expect((await pacts.adminCounts()).total).toBe(await count('pacts'));
  });

  it('closing an account removes its pacts and its place on others’', async () => {
    const zainab = await person('Zainab');
    const own = (await request(http).post('/api/pacts').set(zainab.auth).send(body()).expect(201)).body.id as string;
    const ada = await person('Ada');
    const p = await pacts.create(ada.id, { goal: 'g', rhythm: 'weekly', deadline: '2027-06-01', timezone: 'UTC', partners: [zainab.email] }, START);
    await jobs.tick(START);
    await links.accept(token(to(zainab.email).find((x) => x.subject.includes('accountable'))!.actions[0].href), 'Zainab', START);
    expect((await request(http).get('/api/me/export').set(zainab.auth).expect(200)).body).toMatchObject({ pacts: [{ id: own }], pactPartnerships: [{ status: 'accepted' }] });
    await request(http).delete('/api/me').set(zainab.auth).expect(200);
    expect(await count('pacts WHERE id = $1', [own])).toBe(0);
    expect((await pacts.get(ada.id, p.id)).partners[0]).toMatchObject({ status: 'left', name: null, email: expect.stringMatching(/^removed-/) });
    expect(await count('pact_emails WHERE recipient = $1', [zainab.email])).toBe(0);
  });
});
