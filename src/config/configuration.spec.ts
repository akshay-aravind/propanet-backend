import { validateEnv } from './configuration';

const base = { DATABASE_URL: 'postgresql://x', JWT_SECRET: 'dev-secret' };

describe('validateEnv', () => {
  it('accepts a minimal development environment', () => {
    expect(() => validateEnv({ ...base })).not.toThrow();
  });

  it('requires the database URL and signing secret', () => {
    expect(() => validateEnv({ JWT_SECRET: 's' })).toThrow(/DATABASE_URL/);
    expect(() => validateEnv({ DATABASE_URL: 'x' })).toThrow(/JWT_SECRET/);
  });

  it('accepts whole-number settings and rejects anything else', () => {
    expect(() =>
      validateEnv({ ...base, PORT: '4000', TRUST_PROXY_HOPS: '0' }),
    ).not.toThrow();
    expect(() => validateEnv({ ...base, PORT: 'abc' })).toThrow(/PORT/);
    expect(() =>
      validateEnv({ ...base, SUPPORT_GRANT_MAX_HOURS: '8h' }),
    ).toThrow(/SUPPORT_GRANT_MAX_HOURS/);
    expect(() => validateEnv({ ...base, REFRESH_TOKEN_TTL_DAYS: '0' })).toThrow(
      /REFRESH_TOKEN_TTL_DAYS/,
    );
  });

  it('refuses a weak secret or a missing CORS origin in production', () => {
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        CORS_ORIGINS: 'https://a',
      }),
    ).toThrow(/JWT_SECRET/);
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        JWT_SECRET: 'x'.repeat(32),
      }),
    ).toThrow(/CORS_ORIGINS/);
  });

  it('keeps the tax rate a fraction', () => {
    expect(() => validateEnv({ ...base, TAX_RATE: '5' })).toThrow(/TAX_RATE/);
  });
});
