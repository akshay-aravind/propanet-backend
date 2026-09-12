/**
 * Typed application configuration, loaded once from the environment.
 *
 * `validateEnv` runs at boot (wired in AppModule via ConfigModule.forRoot's
 * `validate`) so the process fails fast with a clear message if a required secret
 * is missing, rather than throwing deep inside a request later.
 */

export interface AppConfig {
  port: number;
  jwtSecret: string;
  // Token lifetimes. Access/identity tokens are deliberately short — authority is
  // re-derived from the DB on every request, not trusted from a long-lived token.
  accessTokenTtl: string;
  identityTokenTtl: string;
  platformTokenTtl: string;
  refreshTokenTtlDays: number;
  // Allowed browser origins for the SPA. Comma-separated; defaults to the Vite dev
  // server. The API is token-based (Bearer), so credentialed cookies are not needed.
  corsOrigins: string[];
}

const REQUIRED_VARS = ['DATABASE_URL', 'JWT_SECRET'] as const;

export function validateEnv(
  env: Record<string, unknown>,
): Record<string, unknown> {
  const missing = REQUIRED_VARS.filter((k) => {
    const v = env[k];
    return typeof v !== 'string' || v.trim() === '';
  });
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. ` +
        `See .env.example.`,
    );
  }
  return env;
}

export function loadConfig(): AppConfig {
  return {
    port: parseInt(process.env.PORT ?? '4000', 10),
    jwtSecret: process.env.JWT_SECRET as string,
    accessTokenTtl: process.env.ACCESS_TOKEN_TTL ?? '15m',
    identityTokenTtl: process.env.IDENTITY_TOKEN_TTL ?? '15m',
    platformTokenTtl: process.env.PLATFORM_TOKEN_TTL ?? '15m',
    refreshTokenTtlDays: parseInt(
      process.env.REFRESH_TOKEN_TTL_DAYS ?? '7',
      10,
    ),
    corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:5173')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  };
}
