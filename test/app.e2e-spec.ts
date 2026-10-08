import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter.js';

// Needs a throwaway Postgres: DATABASE_URL=postgresql://... npm run test:e2e
// Example: docker run -d -p 5544:5432 -e POSTGRES_PASSWORD=test -e POSTGRES_DB=stakesync postgres:16
const run = process.env.DATABASE_URL ? describe : describe.skip;

run('API (e2e)', () => {
  let app: INestApplication<App>;
  const email = `e2e${Date.now()}@example.com`;
  let token = '';

  beforeAll(async () => {
    process.env.CHAIN_WORKERS = 'false';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('reports health', () => request(app.getHttpServer()).get('/api/health').expect(200).expect((r) => expect(r.body.db).toBe(true)));

  it('signs up and reads the profile', async () => {
    const r = await request(app.getHttpServer()).post('/api/auth/signup').send({ name: 'E2E Person', email, password: 'correct horse battery' }).expect(201);
    token = r.body.accessToken;
    const me = await request(app.getHttpServer()).get('/api/me').set('Authorization', `Bearer ${token}`).expect(200);
    expect(me.body.verificationLevel).toBe('Basic');
  });

  it('never shows raw errors', async () => {
    const r = await request(app.getHttpServer()).post('/api/auth/login').send({ email, password: 'wrong password' }).expect(401);
    expect(r.body).toEqual({ code: 'invalid_credentials', message: expect.any(String) });
    const bad = await request(app.getHttpServer()).post('/api/challenges').set('Authorization', `Bearer ${token}`).send({ title: 'x' }).expect(400);
    expect(bad.body.code).toBe('invalid_input');
    expect(JSON.stringify(bad.body)).not.toMatch(/\.(ts|js):\d+|stack/);
  });

  it('requires a confirmed email to create challenges', async () => {
    const start = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const r = await request(app.getHttpServer())
      .post('/api/challenges')
      .set('Authorization', `Bearer ${token}`)
      .send({ host: 'me', title: 'E2E Habit', description: 'A short habit challenge for the end-to-end test.', category: 'Productivity', privacy: 'public', providers: ['photo'], mode: 'days', duration: 7, required: 5, start, stakeMode: 'none', preset: 'gentle' })
      .expect(403);
    expect(r.body.code).toBe('email_unverified');
  });

  it('keeps admin endpoints away from member tokens', () => request(app.getHttpServer()).get('/api/admin/overview').set('Authorization', `Bearer ${token}`).expect(403));
});
