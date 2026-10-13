import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter.js';
import { LogsService } from '../src/core/logs/logs.service.js';

// Needs a throwaway Postgres: DATABASE_URL=postgresql://... npm run test:e2e
const run = process.env.DATABASE_URL ? describe : describe.skip;

run('Rate limits (e2e)', () => {
  let app: INestApplication<App>;
  let http: ReturnType<INestApplication<App>['getHttpServer']>;

  beforeAll(async () => {
    Object.assign(process.env, { CHAIN_WORKERS: 'false' });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter(app.get(LogsService)));
    await app.init();
    http = app.getHttpServer();
  });

  afterAll(() => app.close());

  it('stops guessing invite codes after 30 tries, with a plain message', async () => {
    for (let i = 0; i < 30; i++) await request(http).get(`/api/invites/GUESS${i}`).expect(404);
    const r = await request(http).get('/api/invites/GUESS31').expect(429);
    expect(r.body).toEqual({ code: 'rate_limited', message: expect.stringMatching(/wait a moment/i) });
  });

  it('caps bursts: no more than 40 requests in 10 seconds', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 45; i++) codes.push((await request(http).get('/api/challenges?limit=1')).status);
    expect(codes.slice(0, 40).every((c) => c === 200)).toBe(true);
    expect(codes.slice(40)).toContain(429);
  });
});
