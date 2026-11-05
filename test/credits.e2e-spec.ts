import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { DataSource } from 'typeorm';
import { vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter.js';
import { LogsService } from '../src/core/logs/logs.service.js';
import { LifecycleService } from '../src/modules/challenges/lifecycle.service.js';
import { CreditRequestsService } from '../src/modules/credits/credit-requests.service.js';
import { StorageService } from '../src/core/storage.service.js';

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
    const email = `${name}${stamp}@e2e.usestakesync.xyz`;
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
    // Tests never touch real file storage: uploads go to a throwaway folder on disk.
    Object.assign(process.env, {
      CHAIN_WORKERS: 'false',
      PAYSTACK_SECRET_KEY: 'sk_test_e2e',
      PAYSTACK_ENABLED: 'true',
      PAYSTACK_CURRENCY: 'NGN',
      CREDIT_PRICE: '1600',
      STORAGE_DRIVER: 'local',
      STORAGE_LOCAL_DIR: `${tmpdir()}/stakesync-e2e-uploads`,
      STORAGE_PUBLIC_URL: '',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true }); // as in main.ts, for signed webhooks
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
    expect(await creditsOf('host')).toEqual({ balance: 100, locked: 0, cashable: 0 });
    expect(await creditsOf('bola')).toEqual({ balance: 100, locked: 0, cashable: 0 });
  });

  it('finishes onboarding with every interest picked, so a refresh stays signed in', async () => {
    const all = ['Coding', 'Web3', 'Fitness', 'Learning', 'Building', 'Writing', 'Content Creation', 'Productivity', 'Gaming', 'Languages', 'Social', 'Lifestyle'];
    await request(http).patch('/api/me').set(as('host')).send({ fundingPreference: 'local', interests: all }).expect(200);
    await request(http).patch('/api/me').set(as('host')).send({ onboarded: true }).expect(200);
    const me = (await request(http).get('/api/me').set(as('host')).expect(200)).body;
    expect(me.onboarded).toBe(true);
    expect(me.interests).toHaveLength(12);
  });

  it('stores an uploaded PDF book in 8-page chunks so readers load it a few pages at a time', async () => {
    const { PDFDocument, StandardFonts } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 19; i++) {
      doc.addPage([400, 500]).drawText(`Page ${i}. ` + 'Differential equations describe how things change over time. '.repeat(3), { x: 20, y: 400, size: 9, font, maxWidth: 360 });
    }
    const pdf = Buffer.from(await doc.save());
    const r = await request(http).post('/api/reading/books').set(as('host')).attach('file', pdf, { filename: 'mth202.pdf', contentType: 'application/pdf' }).expect(201);
    expect(r.body).toMatchObject({ format: 'pdf', pageCount: 19 });
    const rows = await data.query<{ index: number; first_page: number; last_page: number }[]>('SELECT index, first_page, last_page FROM reading_book_chunks WHERE book_id = $1 ORDER BY index', [r.body.id]);
    expect(rows.map((c) => [c.index, c.first_page, c.last_page])).toEqual([
      [0, 1, 8],
      [1, 9, 16],
      [2, 17, 19],
    ]);
  });

  it('builds link previews: invites reveal their challenge, private pages stay generic, banners become 1200x630 cards', async () => {
    const pub = (await request(http).post('/api/challenges').set(as('host')).send(challenge('Preview Public')).expect(201)).body.id;
    const priv = (await request(http).post('/api/challenges').set(as('host')).send(challenge('Preview Private', { privacy: 'private' })).expect(201)).body.id;
    const [{ invite_code: code }] = await data.query<{ invite_code: string }[]>('SELECT invite_code FROM challenges WHERE slug = $1', [priv]);

    const fromInvite = (await request(http).get('/api/previews').query({ path: `/i/${code}` }).expect(200)).body;
    expect(fromInvite).toMatchObject({ title: 'Preview Private · Stake-Sync', image: null });
    expect((await request(http).get('/api/previews').query({ path: `/c/${priv}` }).expect(200)).body.title).toBe('Stake-Sync');
    expect((await request(http).get('/api/previews').query({ path: `/c/${pub}` }).expect(200)).body.title).toBe('Preview Public · Stake-Sync');
    expect((await request(http).get('/api/previews').query({ path: '/explore' }).expect(200)).body).toMatchObject({ title: 'Stake-Sync', image: null });
    await request(http).get('/api/previews/image').query({ path: `/c/${pub}` }).expect(404);

    // With a banner, the preview points at a generated card.
    const sharp = (await import('sharp')).default;
    const banner = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#2b54f5' } }).png().toBuffer();
    const storage = app.get(StorageService);
    const url = storage.url(await storage.put('public/banners', banner, 'image/png'));
    await data.query('UPDATE challenges SET banner_url = $1 WHERE slug = $2', [url, pub]);
    const withBanner = (await request(http).get('/api/previews').query({ path: `/c/${pub}` }).expect(200)).body;
    expect(withBanner.image).toContain('/api/previews/image?path=');
    const img = await request(http).get('/api/previews/image').query({ path: `/c/${pub}` }).buffer(true).expect(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    const meta = await sharp(img.body as Buffer).metadata();
    expect([meta.width, meta.height]).toEqual([1200, 630]);
  });

  it('keeps credit challenges off the escrow with the same fees as USDC', async () => {
    const r = await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit Fees')).expect(201);
    expect(r.body).toMatchObject({ currency: 'credits', escrow: null, settingUp: false, fees: { joinPercent: 2, platformSharePercent: 60 } });
  });

  it('refuses real-money challenges while they are switched off', async () => {
    const r = await request(http).post('/api/challenges').set(as('host')).send(challenge('Real Money', { currency: undefined })).expect(403);
    expect(r.body.code).toBe('real_money_off');
  });

  it('refuses sponsor pools and no-stake credit challenges', async () => {
    const pool = await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit Pool', { pool: 10 })).expect(400);
    expect(pool.body.code).toBe('invalid_pool');
    const none = await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit None', { stakeMode: 'none' })).expect(400);
    expect(none.body.code).toBe('invalid_stake');
  });

  it('stakes credits plus the 2% joining fee, pays winners 40% of forfeits and refunds both on cancel', async () => {
    const main = (await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit Main')).expect(201)).body.id;
    const other = (await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit Other')).expect(201)).body.id;

    expect((await join('bola', main, 60)).status).toBe(201);
    expect((await join('chidi', main, 20)).status).toBe(201);
    // 60 staked + 1.20 joining fee.
    expect(await creditsOf('bola')).toEqual({ balance: 38.8, locked: 60, cashable: 0 });

    // Not enough credits left for 50 + 1.00 fee, and nothing is left behind.
    const short = await join('bola', other, 50);
    expect(short.status).toBe(402);
    expect(short.body.code).toBe('insufficient_credits');
    const [{ n }] = await data.query<{ n: number }[]>('SELECT COUNT(*)::int AS n FROM participants p JOIN challenges c ON c.id = p.challenge_id WHERE c.slug = $1', [other]);
    expect(n).toBe(0);

    // Cancelling before the start gives the stake straight back.
    expect((await join('bola', other, 10)).status).toBe(201);
    expect((await creditsOf('bola'))!.balance).toBe(28.6);
    await request(http).post(`/api/challenges/${other}/cancel`).set(as('host')).send({ reason: 'Testing' }).expect(201);
    // Stake and joining fee both come back.
    expect((await creditsOf('bola'))!.balance).toBe(38.8);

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

    // bola forfeits 60: the platform keeps 36 (60%), chidi gets their 20 back plus 24 (40%).
    // Credits are never claimed or sent.
    expect(await creditsOf('chidi')).toEqual({ balance: 123.6, locked: 0, cashable: 0 });
    expect(await creditsOf('bola')).toEqual({ balance: 38.8, locked: 0, cashable: 0 });
    const w = await wallet('chidi');
    expect(w.claims).toEqual([]);
    expect(w.locked).toBe(0);
    const history = (await request(http).get('/api/payments/history').set(as('chidi')).expect(200)).body;
    const rows = history.map((h: { kind: string; amount: number; currency: string }) => [h.kind, h.amount, h.currency]);
    expect(rows[0]).toEqual(['Credits returned', 44, 'credits']);
    // The stake and its fee are written together, so their order between themselves isn't fixed.
    expect(rows.slice(1, 3)).toEqual(expect.arrayContaining([['Credits staked', -20, 'credits'], ['Joining fee', -0.4, 'credits']]));
    expect(rows[3]).toEqual(['Welcome credits', 100, 'credits']);
  });

  it('ranks people daily from verified days, without waiting for a challenge to end', async () => {
    // A live challenge: dana verifies 3 of the last days, eve 1, and nothing has settled.
    for (const name of ['dana', 'eve']) await signup(name);
    const slug = (await request(http).post('/api/challenges').set(as('host')).send(challenge('Credit Live')).expect(201)).body.id;
    expect((await join('dana', slug, 5)).status).toBe(201);
    expect((await join('eve', slug, 5)).status).toBe(201);
    const [c] = await data.query<{ id: string }[]>('SELECT id FROM challenges WHERE slug = $1', [slug]);
    await data.query("UPDATE challenges SET status = 'live', starts_at = now() - interval '5 days', join_by = now() - interval '5 days', ends_at = now() + interval '2 days' WHERE id = $1", [c.id]);
    const ps = await data.query<{ id: string; user_id: string }[]>('SELECT id, user_id FROM participants WHERE challenge_id = $1', [c.id]);
    for (const p of ps) {
      const days = p.user_id === people.dana.id ? [0, 1, 2] : [0];
      for (const period of days) {
        await data.query("INSERT INTO verifications (participant_id, challenge_id, user_id, period, state, provider, decided_at) VALUES ($1, $2, $3, $4, 'verified', 'photo', now())", [p.id, c.id, p.user_id, period]);
      }
    }
    const board = (await request(http).get('/api/leaderboards/people').expect(200)).body as { person: { handle: string }; verified30: number; consistency: number }[];
    const rank = (name: string) => board.findIndex((r) => r.person.handle === name || r.person.handle.startsWith(name));
    expect(rank('dana')).toBeGreaterThanOrEqual(0);
    expect(rank('eve')).toBeGreaterThan(rank('dana'));
    expect(board[rank('dana')]).toMatchObject({ verified30: 3, consistency: 100 });
  });

  it('sells credits by card through Paystack, once per payment, only when the payment matches the purchase', async () => {
    // Paystack's API, as seen from the server. The "real" fetch handles everything else.
    const paid = new Map<string, { amount: number; currency: string; status: string; userId: string }>();
    let tamper = true;
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith('https://api.paystack.co')) return real(input, init);
      if (url.endsWith('/transaction/initialize')) {
        const b = JSON.parse(String(init!.body)) as { reference: string; amount: string; currency: string; metadata: { userId: string } };
        // The first checkout is tampered with: ₦8,000 paid instead of ₦16,000.
        paid.set(b.reference, { amount: Number(b.amount) / (tamper ? 2 : 1), currency: b.currency, status: 'success', userId: b.metadata.userId });
        return Response.json({ status: true, data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, reference: b.reference } });
      }
      const ref = decodeURIComponent(url.split('/transaction/verify/')[1] ?? '');
      const tx = paid.get(ref);
      if (!tx) return Response.json({ status: false, message: 'Transaction reference not found' }, { status: 400 });
      return Response.json({ status: true, data: { reference: ref, amount: tx.amount, currency: tx.currency, status: tx.status, metadata: { userId: tx.userId } } });
    });
    const hook = (reference: string) => {
      const raw = JSON.stringify({ event: 'charge.success', data: { reference } });
      return { raw, sig: createHmac('sha512', 'sk_test_e2e').update(raw).digest('hex') };
    };
    try {
      const info = (await request(http).get('/api/credits/purchase').expect(200)).body;
      expect(info).toMatchObject({ card: true, currency: 'NGN', pricePerCredit: 1600 });

      const before = (await creditsOf('host'))!.balance;
      const bad = (await request(http).post('/api/credits/purchase').set(as('host')).send({ credits: 10 }).expect(201)).body;
      expect(bad.authorizationUrl).toContain('checkout.paystack.com');
      const [row] = await data.query<{ status: string; amount_minor: string }[]>('SELECT status, amount_minor FROM purchases WHERE reference = $1', [bad.reference]);
      expect(row).toEqual({ status: 'pending', amount_minor: '1600000' });

      // Bad signature: refused.
      const h1 = hook(bad.reference);
      await request(http).post('/api/credits/paystack/webhook').set('x-paystack-signature', 'nope').set('Content-Type', 'application/json').send(h1.raw).expect(401);
      // Signed, but the amount doesn't match the purchase: acknowledged, nothing credited, flagged.
      await request(http).post('/api/credits/paystack/webhook').set('x-paystack-signature', h1.sig).set('Content-Type', 'application/json').send(h1.raw).expect(200);
      expect((await creditsOf('host'))!.balance).toBe(before);
      await request(http).post(`/api/credits/purchase/${bad.reference}/verify`).set(as('host')).expect(409);
      expect((await data.query<{ status: string }[]>('SELECT status FROM purchases WHERE reference = $1', [bad.reference]))[0].status).toBe('mismatch');

      // An honest checkout credits exactly what was bought, once.
      tamper = false;
      const good = (await request(http).post('/api/credits/purchase').set(as('host')).send({ credits: 10 }).expect(201)).body;
      const h2 = hook(good.reference);
      await request(http).post('/api/credits/paystack/webhook').set('x-paystack-signature', h2.sig).set('Content-Type', 'application/json').send(h2.raw).expect(200);
      expect((await creditsOf('host'))!.balance).toBe(before + 10);

      // The return page and a replayed webhook add nothing more; someone else can't claim it.
      expect((await request(http).post(`/api/credits/purchase/${good.reference}/verify`).set(as('host')).expect(200)).body).toEqual({ status: 'success', credits: 10 });
      await request(http).post('/api/credits/paystack/webhook').set('x-paystack-signature', h2.sig).set('Content-Type', 'application/json').send(h2.raw).expect(200);
      await request(http).post(`/api/credits/purchase/${good.reference}/verify`).set(as('bola')).expect(404);
      expect((await creditsOf('host'))!.balance).toBe(before + 10);
      // Only what was bought can be cashed out.
      expect((await creditsOf('host'))!.cashable).toBe(10);

      const history = (await request(http).get('/api/payments/history').set(as('host')).expect(200)).body;
      expect(history[0]).toMatchObject({ kind: 'Credits bought', amount: 10, currency: 'credits' });
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the money tables append-only, even for a direct database write', async () => {
    const [entry] = await data.query<{ id: string }[]>('SELECT id FROM credit_entries LIMIT 1');
    await expect(data.query(`UPDATE credit_entries SET amount = 999999999 WHERE id = $1`, [entry.id])).rejects.toThrow(/append-only/);
    await expect(data.query(`DELETE FROM credit_entries WHERE id = $1`, [entry.id])).rejects.toThrow(/append-only/);
  });

  it('lets a member leave a challenge early, stopping their checks and forfeiting the whole stake', async () => {
    const before = { bola: (await creditsOf('bola'))!.balance, chidi: (await creditsOf('chidi'))!.balance };
    const slug = (await request(http).post('/api/challenges').set(as('host')).send(challenge('Leave Early')).expect(201)).body.id;
    expect((await join('bola', slug, 30)).status).toBe(201);
    expect((await join('chidi', slug, 30)).status).toBe(201);

    const left = (await request(http).post(`/api/challenges/${slug}/leave`).set(as('bola')).expect(200)).body;
    expect(left).toMatchObject({ status: 'failed', stakeRemaining: 0, penaltySoFar: 30 });
    expect(left.leftAt).toBeTruthy();
    expect((await request(http).post(`/api/challenges/${slug}/leave`).set(as('bola')).expect(409)).body.code).toBe('already_left');
    // Someone who never joined has nothing to leave.
    await request(http).post(`/api/challenges/${slug}/leave`).set(as('host')).expect(404);

    // Run it to the end with every day verified for both: leaving still forfeits.
    const [c] = await data.query<{ id: string }[]>('SELECT id FROM challenges WHERE slug = $1', [slug]);
    await data.query(
      "UPDATE challenges SET status = 'settling', starts_at = now() - interval '8 days', join_by = now() - interval '8 days', ends_at = now() - interval '1 day', dispute_window_secs = 0 WHERE id = $1",
      [c.id],
    );
    const ps = await data.query<{ id: string; user_id: string }[]>('SELECT id, user_id FROM participants WHERE challenge_id = $1', [c.id]);
    for (const p of ps) {
      for (let period = 0; period < 7; period++) {
        await data.query("INSERT INTO verifications (participant_id, challenge_id, user_id, period, state, provider, decided_at) VALUES ($1, $2, $3, $4, 'verified', 'photo', now())", [p.id, c.id, p.user_id, period]);
      }
    }
    await (app.get(LifecycleService) as unknown as { settleOffChain: () => Promise<void> }).settleOffChain();

    const rows = await data.query<{ user_id: string; status: string; completed: boolean }[]>('SELECT user_id, status, completed FROM participants WHERE challenge_id = $1', [c.id]);
    expect(rows.find((r) => r.user_id === people.bola.id)).toMatchObject({ status: 'failed', completed: false });
    // bola gets nothing back (30 stake + 0.60 fee gone). chidi pays the 0.60 fee, gets 30 back plus 40% of bola's 30.
    expect(Math.round(((await creditsOf('bola'))!.balance - before.bola) * 100) / 100).toBe(-30.6);
    expect(Math.round(((await creditsOf('chidi'))!.balance - before.chidi) * 100) / 100).toBe(11.4);
  });

  it('takes credit requests, one open at a time and three a month, and pays each approval once', async () => {
    const start = (await creditsOf('host'))!.balance;
    const svc = app.get(CreditRequestsService);
    expect((await request(http).get('/api/credits/requests').set(as('host')).expect(200)).body).toMatchObject({ amounts: [25, 50, 100], left: 3, requests: [] });

    await request(http).post('/api/credits/requests').set(as('host')).send({ amount: 30, reason: 'For the weekend chess challenge' }).expect(400);
    await request(http).post('/api/credits/requests').set(as('host')).send({ amount: 50, reason: 'short' }).expect(400);

    const first = (await request(http).post('/api/credits/requests').set(as('host')).send({ amount: 50, reason: 'For the weekend chess challenge' }).expect(201)).body;
    expect(first).toMatchObject({ amount: 50, status: 'pending', granted: null });
    expect((await request(http).post('/api/credits/requests').set(as('host')).send({ amount: 25, reason: 'Another one while waiting' }).expect(409)).body.code).toBe('request_open');

    // Members can't decide requests.
    await request(http).post(`/api/admin/credit-requests/${first.id}`).set(as('host')).send({ approve: true, note: 'Sure' }).expect(403);

    // Granting less than asked adds exactly that, once.
    await svc.decide(people.host.id, first.id, true, 'Here is half to start', 25);
    await expect(svc.decide(people.host.id, first.id, true, 'Again')).rejects.toMatchObject({ code: 'already_decided' });
    expect((await creditsOf('host'))!.balance).toBe(start + 25);
    const history = (await request(http).get('/api/payments/history').set(as('host')).expect(200)).body;
    expect([history[0].kind, history[0].amount]).toEqual(['Credits granted', 25]);
    const queue = await svc.list('approved');
    expect(queue.find((r) => r.id === first.id)).toMatchObject({ granted: 25, balance: start + 25, requestsTotal: 1 });

    // A decline adds nothing; the third request of the month is the last.
    const second = (await request(http).post('/api/credits/requests').set(as('host')).send({ amount: 100, reason: 'Hosting a reading challenge' }).expect(201)).body;
    await svc.decide(people.host.id, second.id, false, 'You still have plenty of credits');
    expect((await creditsOf('host'))!.balance).toBe(start + 25);
    const third = (await request(http).post('/api/credits/requests').set(as('host')).send({ amount: 25, reason: 'One more for a duel' }).expect(201)).body;
    await svc.decide(people.host.id, third.id, false, 'Not this time');
    expect((await request(http).post('/api/credits/requests').set(as('host')).send({ amount: 25, reason: 'And one more for luck' }).expect(429)).body.code).toBe('request_limit');
    expect((await request(http).get('/api/credits/requests').set(as('host')).expect(200)).body).toMatchObject({ left: 0 });
  });
});
