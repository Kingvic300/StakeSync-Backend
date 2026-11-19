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
import { transferReference, WithdrawalsService } from '../src/modules/credits/withdrawals.service.js';
import { SettingsService } from '../src/core/settings.service.js';
import { CreditsService } from '../src/modules/credits/credits.service.js';
import { Keypair } from '@stellar/stellar-sdk';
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
  // Account numbers are unique in the database, so each run uses its own.
  const rubiesNumber = `99${String(stamp).slice(-8)}`;
  const paystackNumber = `88${String(stamp).slice(-8)}`;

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
    // A fresh market rate, so naira buying and payouts aren't paused and nothing calls the live FX feed.
    // ₦1,550 per dollar: the ₦1,600 buy rate and ₦1,500 payout rate below are both within 3%.
    await app.get(SettingsService).set('fx_usd_ngn', { rate: 1550, fetchedAt: new Date(Date.now() + 365 * 86_400_000).toISOString(), sourceUpdatedAt: null });
    for (const name of ['host', 'bola', 'chidi']) await signup(name);
  });

  afterAll(async () => {
    await app.close();
  });

  it('gives every new account $100 in credits', async () => {
    expect(await creditsOf('host')).toMatchObject({ balance: 100, bought: 0, welcome: 100, locked: 0, cashable: 0 });
    expect(await creditsOf('bola')).toMatchObject({ balance: 100, locked: 0, cashable: 0 });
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
    expect(await creditsOf('bola')).toMatchObject({ balance: 38.8, locked: 60, cashable: 0 });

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
    expect(await creditsOf('chidi')).toMatchObject({ balance: 123.6, locked: 0, cashable: 0 });
    expect(await creditsOf('bola')).toMatchObject({ balance: 38.8, locked: 0, cashable: 0 });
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
      // Underpaying flagged the buyer: a restricted account can't start another checkout until a reviewer reinstates it.
      await vi.waitFor(async () => expect((await data.query<{ status: string }[]>('SELECT status FROM users WHERE id = $1', [people.host.id]))[0].status).toBe('restricted'));
      expect((await request(http).post('/api/credits/purchase').set(as('host')).send({ credits: 10 }).expect(403)).body.code).toBe('account_restricted');
      await data.query("UPDATE users SET status = 'active', status_reason = NULL WHERE id = $1", [people.host.id]);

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
      // Only what was bought can be cashed out, and a card purchase waits 14 days first.
      expect((await creditsOf('host'))!.cashable).toBe(0);
      expect((await request(http).get('/api/withdrawals').set(as('host')).expect(200)).body).toMatchObject({ cashable: 0, held: 10 });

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

  it('ends a 1-on-1 at once when someone forfeits, and the other person wins', async () => {
    // Earlier tests spent most of bola's welcome credits.
    await app.get(CreditsService).add(people.bola.id, 'grant', 20_000_000n, 'grant:e2e-duel-forfeit');
    const before = { bola: (await creditsOf('bola'))!.balance, chidi: (await creditsOf('chidi'))!.balance };
    const slug = (await request(http).post('/api/challenges').set(as('chidi')).send(challenge('Duel Forfeit', { format: 'duel', stakeMode: 'fixed', stake: 10, range: undefined, privacy: 'private' })).expect(201)).body.id as string;
    const code = (await data.query<{ invite_code: string }[]>('SELECT invite_code FROM challenges WHERE slug = $1', [slug]))[0].invite_code;
    const rules = async (name: string) => (await request(http).get(`/api/challenges/${slug}`).set(as(name)).expect(200)).body.rulesHash as string;
    // Fetch the rules first: two supertest requests can't be open at once on the same server.
    const hashChidi = await rules('chidi');
    await request(http).post(`/api/challenges/${slug}/join`).set(as('chidi')).send({ acceptedRulesHash: hashChidi, stake: 10 }).expect(201);
    // A private challenge's rules aren't shown to outsiders; the invitee accepts the same rules.
    await request(http).post(`/api/challenges/${slug}/join`).set(as('bola')).send({ acceptedRulesHash: hashChidi, stake: 10, code }).expect(201);

    await request(http).post(`/api/challenges/${slug}/leave`).set(as('bola')).expect(200);
    const [c] = await data.query<{ status: string }[]>('SELECT status FROM challenges WHERE slug = $1', [slug]);
    expect(c.status).toBe('ended');
    // bola loses the 10 stake (and the joining fee); chidi gets theirs back plus 10, less the 20% fee.
    expect(Math.round(((await creditsOf('chidi'))!.balance - before.chidi) * 100) / 100).toBe(-0.2 + 8);
    expect(Math.round(((await creditsOf('bola'))!.balance - before.bola) * 100) / 100).toBe(-10.2);
  });

  it('keeps a 5% early-leave fee from a stake forfeited after the start, and charges 1% for a freeze', async () => {
    const before = { bola: (await creditsOf('bola'))!.balance, host: (await creditsOf('host'))!.balance };
    const slug = (await request(http).post('/api/challenges').set(as('chidi')).send(challenge('Leave Fee', { freeze: true })).expect(201)).body.id;
    const rules = (await request(http).get(`/api/challenges/${slug}`).set(as('bola')).expect(200)).body;
    expect(rules.fees).toMatchObject({ leavePercent: 5, freezePercent: 1 });
    // Earlier tests spent most of bola's welcome credits.
    await app.get(CreditsService).add(people.bola.id, 'grant', 20_000_000n, 'grant:e2e-leave-fee');
    before.bola += 20;
    expect((await join('bola', slug, 10)).status).toBe(201);
    expect((await join('host', slug, 10)).status).toBe(201);

    // Day 2 of 7.
    const [c] = await data.query<{ id: string }[]>('SELECT id FROM challenges WHERE slug = $1', [slug]);
    await data.query("UPDATE challenges SET status = 'live', starts_at = now() - interval '1 day', join_by = now() - interval '1 day', ends_at = now() + interval '6 days' WHERE id = $1", [c.id]);

    // A freeze costs 1% of the 10 stake, once.
    expect((await request(http).post(`/api/challenges/${slug}/freeze`).set(as('host')).send({ day: 3 }).expect(201)).body).toMatchObject({ status: 'frozen', fee: 0.1 });
    expect((await request(http).post(`/api/challenges/${slug}/freeze`).set(as('host')).send({ day: 3 }).expect(409)).body.code).toBe('freeze_used');
    expect(Math.round(((await creditsOf('host'))!.balance - before.host) * 100) / 100).toBe(-10.3);

    // Leaving after the start: 5% of the stake is kept before forfeits are split.
    await request(http).post(`/api/challenges/${slug}/leave`).set(as('bola')).expect(200);
    const [left] = await data.query<{ leave_fee: string }[]>('SELECT leave_fee FROM participants WHERE challenge_id = $1 AND user_id = $2', [c.id, people.bola.id]);
    expect(left.leave_fee).toBe('500000');

    await data.query("UPDATE challenges SET status = 'settling', starts_at = now() - interval '8 days', ends_at = now() - interval '1 day', dispute_window_secs = 0 WHERE id = $1", [c.id]);
    const ps = await data.query<{ id: string; user_id: string }[]>('SELECT id, user_id FROM participants WHERE challenge_id = $1', [c.id]);
    for (const p of ps) {
      for (let period = 0; period < 7; period++) {
        await data.query("INSERT INTO verifications (participant_id, challenge_id, user_id, period, state, provider, decided_at) VALUES ($1, $2, $3, $4, 'verified', 'photo', now())", [p.id, c.id, p.user_id, period]);
      }
    }
    await (app.get(LifecycleService) as unknown as { settleOffChain: () => Promise<void> }).settleOffChain();

    // bola: 10 stake + 0.20 joining fee gone, nothing more. host: 10.20 + 0.10 in, 10 back plus 40% of (10 - 0.50).
    expect(Math.round(((await creditsOf('bola'))!.balance - before.bola) * 100) / 100).toBe(-10.2);
    expect(Math.round(((await creditsOf('host'))!.balance - before.host) * 100) / 100).toBe(3.5);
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
    const queue = (await svc.list('approved')).items;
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

  /** Puts bought credits straight in the ledger, as a paid top-up would. */
  const buy = (name: string, usd: number) =>
    data.query("INSERT INTO credit_entries (user_id, kind, bucket, amount, ref) VALUES ($1, 'purchase', 'bought', $2, $3)", [people[name].id, String(usd * 1_000_000), `e2e-buy:${name}:${Date.now()}:${Math.random()}`]);

  it('keeps bought and welcome credits apart, and pays bought-credit winnings as bought credits', async () => {
    const before = { bola: (await creditsOf('bola'))!, chidi: (await creditsOf('chidi'))! };
    // (host is flagged by the Paystack tampering test above, so chidi hosts this one.)
    const slug = (await request(http).post('/api/challenges').set(as('chidi')).send(challenge('Bought Main', { creditPool: 'bought' })).expect(201)).body.id;
    expect((await request(http).get(`/api/challenges/${slug}`).set(as('bola')).expect(200)).body.creditPool).toBe('bought');
    // Bought credits are real money, so the account checks for USDC stakes apply. These test
    // accounts are minutes old, so relax that here; the checks themselves are tested elsewhere.
    const [{ verification_level: level }] = await data.query<{ verification_level: string }[]>('SELECT verification_level FROM challenges WHERE slug = $1', [slug]);
    expect(level).toBe('Enhanced');
    await data.query("UPDATE challenges SET verification_level = 'Basic' WHERE slug = $1", [slug]);

    // Welcome credits can't pay into a bought-credit challenge: bola has only welcome credits so far.
    expect(before.bola.bought).toBe(0);
    const welcomeOnly = await join('bola', slug, 5);
    expect(welcomeOnly.status).toBe(402);
    expect(welcomeOnly.body.code).toBe('insufficient_credits');
    expect((await creditsOf('bola'))!.welcome).toBe(before.bola.welcome);

    await buy('bola', 50);
    await buy('chidi', 50);

    expect((await join('bola', slug, 20)).status).toBe(201);
    expect((await join('chidi', slug, 20)).status).toBe(201);
    // 20 + 0.40 fee each, all from the bought bucket.
    expect(await creditsOf('bola')).toMatchObject({ bought: 29.6, welcome: before.bola.welcome, cashable: 29.6 });

    const [c] = await data.query<{ id: string }[]>('SELECT id FROM challenges WHERE slug = $1', [slug]);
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
    // chidi: 29.60 left + 20 back + 40% of bola's 20 = 57.60, all withdrawable. Welcome untouched.
    expect(await creditsOf('chidi')).toMatchObject({ bought: 57.6, welcome: before.chidi.welcome, cashable: 57.6 });
    expect(await creditsOf('bola')).toMatchObject({ bought: 29.6, cashable: 29.6 });
  });

  it('withdraws bought credits only, after the cooling-off period, with approvals and one payment per reference', async () => {
    // Offline: no Paystack name checks here (the Paystack test below covers them).
    process.env.PAYSTACK_ENABLED = 'false';
    const svc = app.get(WithdrawalsService);
    const settings = app.get(SettingsService);
    const backdate = (id: string) => data.query("UPDATE payout_accounts SET created_at = now() - interval '2 days' WHERE id = $1", [id]);
    const cashable = async (name: string) => (await creditsOf(name))!.cashable;

    // USDC payouts are off unless switched on.
    // USDC payouts go to Stellar addresses.
    const address = Keypair.random().publicKey();
    expect((await request(http).post('/api/withdrawals/accounts').set(as('chidi')).send({ currency: 'USDC', address }).expect(403)).body.code).toBe('usdc_off');
    process.env.USDC_PAYOUTS_ENABLED = 'true';

    // New payout details wait 24 hours.
    await request(http).post('/api/withdrawals/accounts').set(as('chidi')).send({ currency: 'USDC', address: 'not-an-address-at-all-not-an-addr' }).expect(400);
    const usdc = (await request(http).post('/api/withdrawals/accounts').set(as('chidi')).send({ currency: 'USDC', address }).expect(201)).body;
    expect(usdc.opensAt).toBeTruthy();
    expect((await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: usdc.id, amount: 10 }).expect(403)).body.code).toBe('payout_cooldown');
    await backdate(usdc.id);

    // Welcome credits never count; only the bought bucket.
    expect((await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: usdc.id, amount: 100 }).expect(402)).body.code).toBe('insufficient_credits');
    expect((await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: usdc.id, amount: 2 }).expect(400)).body.code).toBe('below_minimum');

    // Asking takes the credits at once; cancelling puts them back.
    const first = (await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: usdc.id, amount: 10 }).expect(201)).body;
    // The 1.5% fee (at least 0.50) comes out of what's sent.
    expect(first).toMatchObject({ status: 'requested', currency: 'USDC', credits: 10, fee: 0.5, amount: '9.50 USDC' });
    expect(await cashable('chidi')).toBe(47.6);
    await request(http).post(`/api/withdrawals/${first.id}/cancel`).set(as('chidi')).expect(204);
    expect(await cashable('chidi')).toBe(57.6);

    // Approve (not your own), pay once, and a reference can't close a second request.
    const second = (await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: usdc.id, amount: 10 }).expect(201)).body;
    await expect(svc.approve(people.chidi.id, second.id)).rejects.toMatchObject({ code: 'own_withdrawal' });
    await expect(svc.markPaid(people.host.id, second.id, 'sig-e2e-1')).rejects.toMatchObject({ code: 'not_approved' });
    expect(await svc.approve(people.host.id, second.id)).toMatchObject({ status: 'approved' });
    await request(http).post(`/api/withdrawals/${second.id}/cancel`).set(as('chidi')).expect(409);
    await svc.markPaid(people.host.id, second.id, 'sig-e2e-1');
    await expect(svc.reject(people.host.id, second.id, 'Too late')).rejects.toMatchObject({ code: 'already_decided' });
    expect(await cashable('chidi')).toBe(47.6);

    // Naira: closed until a rate is set, then locked in at request time.
    const bank = (await request(http).post('/api/withdrawals/accounts').set(as('chidi')).send({ currency: 'NGN', bankCode: '090175', bankName: 'Rubies MFB', accountNumber: '0123456789', accountName: 'Chidi Okafor' }).expect(201)).body;
    await backdate(bank.id);
    expect((await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: bank.id, amount: 10 }).expect(503)).body.code).toBe('rates_unset');
    await settings.set('rates', { ngnPerCreditSell: 1500 });
    const naira = (await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: bank.id, amount: 10 }).expect(201)).body;
    expect(naira).toMatchObject({ currency: 'NGN', rate: 1500, fee: 0.5, amount: '₦14,250.00', to: 'Rubies MFB ••••6789' });
    await settings.set('rates', { ngnPerCreditSell: 1400 });
    expect((await request(http).get('/api/withdrawals').set(as('chidi')).expect(200)).body.withdrawals[0]).toMatchObject({ id: naira.id, rate: 1500 });
    await svc.approve(people.host.id, naira.id);
    await expect(svc.markPaid(people.host.id, naira.id, 'sig-e2e-1')).resolves.toBeUndefined(); // different currency, different namespace
    expect(await cashable('chidi')).toBe(37.6);

    // Rejecting gives the credits back; big ones need two different admins.
    await settings.set('withdrawal_limits', { minUsd: 5, dailyMaxUsd: 500, dualApprovalUsd: 10, cooldownHours: 24 });
    const big = (await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: usdc.id, amount: 10 }).expect(201)).body;
    expect(await svc.approve(people.host.id, big.id)).toMatchObject({ status: 'requested', approvals: 1, approvalsNeeded: 2 });
    await expect(svc.approve(people.host.id, big.id)).rejects.toMatchObject({ code: 'already_approved' });
    await request(http).post(`/api/withdrawals/${big.id}/cancel`).set(as('chidi')).expect(409);
    expect(await svc.approve(people.bola.id, big.id)).toMatchObject({ status: 'approved' });
    await expect(svc.markPaid(people.host.id, big.id, 'sig-e2e-1')).rejects.toMatchObject({ code: 'reference_used' });
    await svc.reject(people.host.id, big.id, 'Address belongs to an exchange that rejects Solana USDC.');
    expect(await cashable('chidi')).toBe(37.6);

    // The daily cap counts everything not rejected or cancelled.
    await settings.set('withdrawal_limits', { minUsd: 5, dailyMaxUsd: 25, dualApprovalUsd: 200, cooldownHours: 24 });
    expect((await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: usdc.id, amount: 6 }).expect(400)).body.code).toBe('daily_limit');
    await settings.set('withdrawal_limits', { minUsd: 5, dailyMaxUsd: 500, dualApprovalUsd: 200, cooldownHours: 24 });

    const queue = (await svc.list('all')).items;
    expect(queue.find((w) => w.id === naira.id)).toMatchObject({ status: 'paid', reference: 'sig-e2e-1', approvedBy: [expect.any(String)] });
    // Switched back off: a saved USDC account can't be used.
    process.env.USDC_PAYOUTS_ENABLED = 'false';
    expect((await request(http).post('/api/withdrawals').set(as('chidi')).send({ accountId: usdc.id, amount: 5 }).expect(403)).body.code).toBe('usdc_off');
  });

  it('buys credits by bank transfer through Rubies, only for confirmed payments, once each', async () => {
    const token = 'e2e-rubies-callback-token-0123456789';
    Object.assign(process.env, { RUBIES_SECRET_KEY: 'SK-e2e', RUBIES_ENABLED: 'true', RUBIES_CALLBACK_TOKEN: token, PAYSTACK_ENABLED: 'false' });
    const confirmed = new Map<string, { amount: string; craccount: string; sessionid: string }>();
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith('https://openapi.rubiesbank.io')) return real(input, init);
      expect((init!.headers as Record<string, string>).Authorization).toBe('SK-e2e');
      const b = JSON.parse(String(init!.body)) as Record<string, string>;
      if (url.endsWith('/createvirtualaccount')) {
        expect(b.callbackurl).toContain(`/api/credits/rubies/callback/${token}`);
        return Response.json({ responsecode: '00', virtualaccount: rubiesNumber, virtualaccountname: b.virtualaccountname, bankname: 'Rubies MFB' });
      }
      if (url.endsWith('/confirmcallbacktransaction')) {
        const hit = confirmed.get(b.paymentreference);
        return Response.json(hit ? { responsecode: '00', ...hit } : { responsecode: '06', responsemessage: 'Unknown transaction' });
      }
      return Response.json({ responsecode: '01' });
    });
    try {
      const settings = app.get(SettingsService);
      await settings.set('rates', { ngnPerCreditSell: 1500, ngnPerCreditBuy: 1600 });
      expect((await request(http).get('/api/credits/deposit').set(as('bola')).expect(200)).body.bank).toEqual({ enabled: true, pricePerCredit: 1600, account: null });
      const acct = (await request(http).post('/api/credits/deposit/bank').set(as('bola')).expect(201)).body;
      expect(acct).toMatchObject({ accountNumber: rubiesNumber, bankName: 'Rubies MFB' });
      // Asking again returns the same account.
      expect((await request(http).post('/api/credits/deposit/bank').set(as('bola')).expect(201)).body.accountNumber).toBe(rubiesNumber);

      const before = (await creditsOf('bola'))!;
      const callback = { craccount: rubiesNumber, amount: '16000.00', paymentreference: 'RB-1', sessionid: 'S-1', originatorname: 'BOLA ADE', bankname: 'GTBank', originatoraccountnumber: '0123456789' };
      // Wrong token: refused. Right token but Rubies doesn't know it (forged): acknowledged, nothing added.
      await request(http).post('/api/credits/rubies/callback/wrong-token').send(callback).expect(401);
      await request(http).post(`/api/credits/rubies/callback/${token}`).send(callback).expect(200);
      expect((await creditsOf('bola'))!.bought).toBe(before.bought);

      // Confirmed: ₦16,000 at ₦1,600 = 10 bought credits, and a replay adds nothing.
      confirmed.set('RB-1', { amount: '16000.00', craccount: rubiesNumber, sessionid: 'S-1' });
      await request(http).post(`/api/credits/rubies/callback/${token}`).send(callback).expect(200);
      await request(http).post(`/api/credits/rubies/callback/${token}`).send(callback).expect(200);
      expect(await creditsOf('bola')).toMatchObject({ bought: before.bought + 10, welcome: before.welcome });

      // The confirmation's amount wins over what the callback claims.
      confirmed.set('RB-2', { amount: '800.00', craccount: rubiesNumber, sessionid: 'S-2' });
      await request(http).post(`/api/credits/rubies/callback/${token}`).send({ ...callback, amount: '800000.00', paymentreference: 'RB-2', sessionid: 'S-2' }).expect(200);
      expect((await creditsOf('bola'))!.bought).toBe(before.bought + 10.5);

      // Payout banks come from Rubies when it's on, else the built-in list.
      expect((await request(http).get('/api/credits/banks').set(as('bola')).expect(200)).body.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
      Object.assign(process.env, { RUBIES_ENABLED: 'false' });
    }
  });

  it('gives members a Paystack account number, credits confirmed transfers into it once, and pays withdrawals through Paystack Transfers', async () => {
    Object.assign(process.env, { PAYSTACK_ENABLED: 'true', PAYSTACK_DVA_ENABLED: 'true', PAYSTACK_TRANSFERS_ENABLED: 'true', RUBIES_ENABLED: 'false' });
    const transfers = new Map<string, { status: string; amount: number }>();
    const charges = new Map<string, Record<string, unknown>>();
    const real = globalThis.fetch;
    const ok = (data: unknown) => Response.json({ status: true, message: 'ok', data });
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith('https://api.paystack.co')) return real(input, init);
      const path = url.slice('https://api.paystack.co'.length);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (path === '/customer') return ok({ customer_code: 'CUS_e2e' });
      if (path === '/dedicated_account') {
        expect(body.customer).toBe('CUS_e2e');
        return ok({ account_number: paystackNumber, account_name: 'STAKESYNC/CHIDI', bank: { name: 'Wema Bank' } });
      }
      if (path.startsWith('/transaction/verify/')) {
        const hit = charges.get(decodeURIComponent(path.split('/').pop()!));
        return hit ? ok(hit) : Response.json({ status: false, message: 'Transaction reference not found' }, { status: 400 });
      }
      if (path.startsWith('/bank/resolve')) {
        return path.includes('account_number=0000000000')
          ? Response.json({ status: false, message: 'Could not resolve account name. Check parameters or try again.' }, { status: 422 })
          : ok({ account_number: '0123456789', account_name: 'CHIDI OKAFOR' });
      }
      if (path.startsWith('/bank?')) return ok([{ name: 'Guaranty Trust Bank', code: '058', active: true }]);
      if (path === '/transferrecipient') return ok({ recipient_code: 'RCP_e2e' });
      if (path === '/transfer') {
        transfers.set(String(body.reference), { status: 'pending', amount: Number(body.amount) });
        return ok({ status: 'pending', reference: body.reference });
      }
      if (path.startsWith('/transfer/verify/')) {
        const ref = decodeURIComponent(path.split('/').pop()!);
        const t = transfers.get(ref);
        return t ? ok({ status: t.status, reference: ref, amount: t.amount }) : Response.json({ status: false, message: 'Transfer not found' }, { status: 404 });
      }
      return Response.json({ status: false, message: `unexpected ${path}` }, { status: 400 });
    });
    const hook = async (event: string, data: Record<string, unknown>) => {
      const raw = JSON.stringify({ event, data });
      return request(http).post('/api/credits/paystack/webhook').set('x-paystack-signature', createHmac('sha512', 'sk_test_e2e').update(raw).digest('hex')).set('Content-Type', 'application/json').send(raw);
    };
    try {
      const settings = app.get(SettingsService);
      await settings.set('rates', { ngnPerCreditSell: 1500, ngnPerCreditBuy: 1600 });

      // Their own account number, from Paystack.
      expect((await request(http).post('/api/credits/deposit/bank').set(as('chidi')).expect(201)).body).toMatchObject({ accountNumber: paystackNumber, bankName: 'Wema Bank' });

      // A transfer in: ₦32,000 at ₦1,600 = 20 bought credits, once, however often Paystack says so.
      const before = (await creditsOf('chidi'))!;
      charges.set('DVA-1', { status: 'success', reference: 'DVA-1', amount: 3_200_000, currency: 'NGN', channel: 'dedicated_nuban', customer: { customer_code: 'CUS_e2e' }, authorization: { sender_name: 'CHIDI O', sender_bank: 'GTBank', sender_bank_account_number: '0123456789' } });
      await hook('charge.success', { reference: 'DVA-1', channel: 'dedicated_nuban' }).then((r) => expect(r.status).toBe(200));
      await hook('charge.success', { reference: 'DVA-1', channel: 'dedicated_nuban' }).then((r) => expect(r.status).toBe(200));
      expect(await creditsOf('chidi')).toMatchObject({ bought: before.bought + 20, welcome: before.welcome });
      // A webhook for a charge Paystack doesn't confirm adds nothing.
      await hook('charge.success', { reference: 'DVA-forged', channel: 'dedicated_nuban' }).then((r) => expect(r.status).toBe(200));
      expect((await creditsOf('chidi'))!.bought).toBe(before.bought + 20);

      // Payout banks and names come from Paystack; an account it can't find is refused.
      // (The list is cached for a day, so an earlier test may already have loaded it.)
      expect((await request(http).get('/api/credits/banks').set(as('chidi')).expect(200)).body.length).toBeGreaterThan(0);
      const bad = await request(http).post('/api/withdrawals/accounts').set(as('chidi')).send({ currency: 'NGN', bankCode: '058', bankName: 'Guaranty Trust Bank', accountNumber: '0000000000', accountName: 'Chidi' });
      expect(bad.body.code).toBe('account_not_found');
      const bank = (await request(http).post('/api/withdrawals/accounts').set(as('chidi')).send({ currency: 'NGN', bankCode: '058', bankName: 'Guaranty Trust Bank', accountNumber: '0123456789', accountName: 'Chidi' }).expect(201)).body;
      expect(bank).toMatchObject({ accountName: 'CHIDI OKAFOR', nameVerified: true });
      await data.query("UPDATE payout_accounts SET created_at = now() - interval '2 days' WHERE id = $1", [bank.id]);

      // Approve, send: a failed transfer goes back to approved; the retry (new reference) pays it.
      const svc = app.get(WithdrawalsService);
      // Straight through the service: the HTTP route's hourly limit was used up by the tests above.
      const w = await svc.request(people.chidi.id, bank.id, 10);
      await expect(svc.send(people.host.id, w.id)).rejects.toMatchObject({ code: 'not_approved' });
      await svc.approve(people.host.id, w.id);
      expect(await svc.send(people.host.id, w.id)).toEqual({ status: 'sending' });
      await expect(svc.send(people.host.id, w.id)).rejects.toMatchObject({ code: 'not_approved' });
      // Can't be rejected while money may be moving.
      await expect(svc.reject(people.host.id, w.id, 'Changed my mind')).rejects.toMatchObject({ code: 'already_decided' });
      const first = transferReference(w.id, 1);
      expect(transfers.get(first)).toEqual({ status: 'pending', amount: 1_425_000 });
      transfers.get(first)!.status = 'failed';
      await hook('transfer.failed', { reference: first }).then((r) => expect(r.status).toBe(200));
      expect((await svc.list('approved')).items.find((x) => x.id === w.id)).toMatchObject({ status: 'approved', reference: null });

      expect(await svc.send(people.host.id, w.id)).toEqual({ status: 'sending' });
      const second = transferReference(w.id, 2);
      transfers.get(second)!.status = 'success';
      await hook('transfer.success', { reference: second }).then((r) => expect(r.status).toBe(200));
      expect((await svc.list('paid')).items.find((x) => x.id === w.id)).toMatchObject({ status: 'paid', reference: second, amount: '₦14,250.00' });
      // The 20 bought by bank transfer wait 7 days before they can be withdrawn.
      expect((await creditsOf('chidi'))!.cashable).toBe(before.cashable - 10);

      // The bank sends a paid transfer back: the withdrawal is reversed and the credits return, fee included.
      transfers.get(second)!.status = 'reversed';
      await hook('transfer.reversed', { reference: second }).then((r) => expect(r.status).toBe(200));
      expect((await svc.list('reversed')).items.find((x) => x.id === w.id)).toMatchObject({ status: 'reversed' });
      expect((await creditsOf('chidi'))!.cashable).toBe(before.cashable);

      // The transfer in is charged back: its 20 credits are taken back once, open withdrawals are
      // cancelled and the account is paused.
      const open = await svc.request(people.chidi.id, bank.id, 5);
      await hook('charge.dispute.create', { id: 1, transaction: { reference: 'DVA-1' } }).then((r) => expect(r.status).toBe(200));
      await hook('charge.dispute.create', { id: 1, transaction: { reference: 'DVA-1' } }).then((r) => expect(r.status).toBe(200));
      expect((await creditsOf('chidi'))!.bought).toBe(before.bought);
      expect((await svc.list('cancelled')).items.find((x) => x.id === open.id)).toBeTruthy();
      await vi.waitFor(async () => expect((await data.query<{ status: string }[]>('SELECT status FROM users WHERE id = $1', [people.chidi.id]))[0].status).toBe('restricted'));
    } finally {
      spy.mockRestore();
      Object.assign(process.env, { PAYSTACK_DVA_ENABLED: 'false', PAYSTACK_TRANSFERS_ENABLED: 'false' });
    }
  });
});
