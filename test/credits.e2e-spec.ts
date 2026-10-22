import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter.js';
import { LogsService } from '../src/core/logs/logs.service.js';
import { LifecycleService } from '../src/modules/challenges/lifecycle.service.js';

// Needs a throwaway Postgres: DATABASE_URL=postgresql://... npm run test:e2e
const run = process.env.DATABASE_URL ? describe : describe.skip;

run('Welcome credits (e2e)', () => {
  let app: INestApplication<App>;
  let http: ReturnType<INestApplication<App>['getHttpServer']>;
  let data: DataSource;
  const stamp = Date.now();
  const password = 'correct horse battery';
  const people: Record<string, { token: string; id: string }> = {};

  async function signup(name: string) {
    const email = `${name}${stamp}@example.com`;
    const r = await request(http).post('/api/auth/signup').send({ name, email, password, acceptTerms: true }).expect(201);
    const [{ id }] = await data.query<{ id: string }[]>('SELECT id FROM users WHERE email = $1', [email]);
    await data.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [id]);
    people[name] = { token: r.body.accessToken, id };
  }

  const as = (name: string) => ({ Authorization: `Bearer ${people[name].token}` });
  const wallet = async (name: string) => (await request(http).get('/api/payments/wallet').set(as(name)).expect(200)).body;

  /** The welcome grant runs in an event listener after sign-up, so give it a moment. */
  async function creditsOf(name: string) {
    for (let i = 0; i < 20; i++) {
      const w = await wallet(name);
      if (w.credits.balance > 0 || i === 19) return w.credits;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const challenge = (title: string, extra: Record<string, unknown> = {}) => ({
    host: 'me',
    title,
    description: 'A credit challenge used by the end-to-end tests.',
    category: 'Productivity',
    privacy: 'public',
    providers: ['photo'],
    mode: 'days',
    duration: 7,
    required: 5,
    start: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10),
    stakeMode: 'range',
    range: [5, 60],
    currency: 'credits',
    preset: 'gentle',
    agreeToRules: true,
    ...extra,
  });

  async function join(name: string, slug: string, stake: number) {
    const c = (await request(http).get(`/api/challenges/${slug}`).set(as(name)).expect(200)).body;
    return request(http).post(`/api/challenges/${slug}/join`).set(as(name)).send({ acceptedRulesHash: c.rulesHash, stake });
  }

  beforeAll(async () => {
    Object.assign(process.env, { CHAIN_WORKERS: 'false' });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter(app.get(LogsService)));
    await app.init();
    http = app.getHttpServer();
    data = app.get(DataSource);
    for (const name of ['host', 'bola', 'chidi']) await signup(name);
  });

  afterAll(async () => {
    await app.close();
  });

  it('gives every new account $100 in credits', async () => {
    expect(await creditsOf('host')).toEqual({ balance: 100, locked: 0 });
    expect(await creditsOf('bola')).toEqual({ balance: 100, locked: 0 });
  });

  it('keeps credit challenges off the escrow and free of fees', async () => {
    const r = await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit Fees')).expect(201);
    expect(r.body).toMatchObject({ currency: 'credits', escrow: null, settingUp: false, fees: { joinPercent: 0, platformSharePercent: 0 } });
  });

  it('refuses sponsor pools and no-stake credit challenges', async () => {
    const pool = await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit Pool', { pool: 10 })).expect(400);
    expect(pool.body.code).toBe('invalid_pool');
    const none = await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit None', { stakeMode: 'none' })).expect(400);
    expect(none.body.code).toBe('invalid_stake');
  });

  it('stakes credits, pays winners in credits and refunds on cancel', async () => {
    const main = (await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit Main')).expect(201)).body.id;
    const other = (await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit Other')).expect(201)).body.id;

    expect((await join('bola', main, 60)).status).toBe(201);
    expect((await join('chidi', main, 20)).status).toBe(201);
    expect(await creditsOf('bola')).toEqual({ balance: 40, locked: 60 });

    // Not enough credits left, and nothing is left behind.
    const short = await join('bola', other, 50);
    expect(short.status).toBe(402);
    expect(short.body.code).toBe('insufficient_credits');
    const [{ n }] = await data.query<{ n: number }[]>('SELECT COUNT(*)::int AS n FROM participants p JOIN challenges c ON c.id = p.challenge_id WHERE c.slug = $1', [other]);
    expect(n).toBe(0);

    // Cancelling before the start gives the stake straight back.
    expect((await join('bola', other, 10)).status).toBe(201);
    expect((await creditsOf('bola'))!.balance).toBe(30);
    await request(http).post(`/api/challenges/${other}/cancel`).set(as('host')).send({ reason: 'Testing' }).expect(201);
    expect((await creditsOf('bola'))!.balance).toBe(40);

    // Run the main challenge to its end: chidi verifies every day, bola misses every day.
    const [c] = await data.query<{ id: string }[]>('SELECT id FROM challenges WHERE slug = $1', [main]);
    await data.query(
      "UPDATE challenges SET status = 'settling', starts_at = now() - interval '8 days', join_by = now() - interval '8 days', ends_at = now() - interval '1 day', dispute_window_secs = 0 WHERE id = $1",
      [c.id],
    );
    const ps = await data.query<{ id: string; user_id: string }[]>('SELECT id, user_id FROM participants WHERE challenge_id = $1', [c.id]);
    for (const p of ps) {
      const won = p.user_id === people.chidi.id;
      if (!won) await data.query('UPDATE participants SET missed_count = 7 WHERE id = $1', [p.id]);
      for (let period = 0; period < 7; period++) {
        await data.query("INSERT INTO verifications (participant_id, challenge_id, user_id, period, state, provider, decided_at) VALUES ($1, $2, $3, $4, $5, 'photo', now())", [
          p.id,
          c.id,
          p.user_id,
          period,
          won ? 'verified' : 'failed',
        ]);
      }
    }
    await (app.get(LifecycleService) as unknown as { settleOffChain: () => Promise<void> }).settleOffChain();

    // chidi gets their 20 back plus bola's forfeited 60; credits are never claimed or sent.
    expect(await creditsOf('chidi')).toEqual({ balance: 160, locked: 0 });
    expect(await creditsOf('bola')).toEqual({ balance: 40, locked: 0 });
    const w = await wallet('chidi');
    expect(w.claims).toEqual([]);
    expect(w.locked).toBe(0);
    const history = (await request(http).get('/api/payments/history').set(as('chidi')).expect(200)).body;
    expect(history.map((h: { kind: string; amount: number; currency: string }) => [h.kind, h.amount, h.currency])).toEqual([
      ['Credits returned', 80, 'credits'],
      ['Credits staked', -20, 'credits'],
      ['Welcome credits', 100, 'credits'],
    ]);
  });
});
