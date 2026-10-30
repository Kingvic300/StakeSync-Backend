import { assertSafeEnv } from './validate-env.js';

const safe = {
  NODE_ENV: 'production',
  JWT_SECRET: 'x'.repeat(40),
  ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  DATABASE_URL: 'postgresql://db/stakesync',
  CORS_ORIGINS: 'https://app.stakesync.app',
  APP_URL: 'https://app.stakesync.app',
};

describe('production configuration', () => {
  it('starts with safe settings', () => {
    expect(() => assertSafeEnv(safe)).not.toThrow();
  });

  it('refuses a short JWT secret', () => {
    expect(() => assertSafeEnv({ ...safe, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
  });
});
