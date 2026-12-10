/**
 * Typed application configuration, loaded once from the environment.
 *
 * `validateEnv` runs at boot (wired in AppModule via ConfigModule.forRoot's
 * `validate`) so the process fails fast with a clear message if a required secret
 * is missing, rather than throwing deep inside a request later.
 */

export interface AppConfig {
  nodeEnv: string;
  isProduction: boolean;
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
  // Sales tax applied to trade documents, as a fraction (0.05 = 5% UAE VAT). Single
  // source of truth for every total the system computes — see src/common/money.ts.
  taxRate: number;
  // Longest a support access grant may be issued for. Staff impersonation is
  // time-boxed by policy, not by whatever the requester typed.
  supportGrantMaxHours: number;
  // How many reverse-proxy hops to trust for the client IP (Express 'trust proxy').
  // 0 = connected directly. Drives per-IP rate limiting, so it must match the real
  // deployment: too low and every user shares the proxy's limit, too high and a
  // client can forge its own address.
  trustProxyHops: number;
  // Database pool size per API process. Size it so (processes × dbPoolMax) stays
  // under Postgres max_connections with headroom for migrations and a psql session.
  dbPoolMax: number;
  // Longest any single statement may run before Postgres cancels it. Prisma gives
  // up on an interactive transaction after 5 s, but Postgres keeps executing the
  // abandoned statement — burning CPU for a client that has already been told it
  // failed. Matching the two means the database stops when the app does.
  dbStatementTimeoutMs: number;
  // The in-process scheduler (src/work): polls the background-work queue and runs
  // the expiry/overdue/purge sweeps. On by default; off under NODE_ENV=test, where
  // the e2e suite drives the queue explicitly. Every API process may run it — they
  // coordinate through the database.
  schedulerEnabled: boolean;
  workPollMs: number;
  sweepIntervalMs: number;
}

const REQUIRED_VARS = ['DATABASE_URL', 'JWT_SECRET'] as const;

// A weak signing secret undermines every token in the system, so production refuses
// to start with one. Development is left alone so `yarn start:dev` stays frictionless.
const MIN_PRODUCTION_SECRET_LENGTH = 32;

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

  if (env.NODE_ENV === 'production') {
    const secret = env.JWT_SECRET as string;
    if (secret.length < MIN_PRODUCTION_SECRET_LENGTH) {
      throw new Error(
        `JWT_SECRET must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in ` +
          `production (got ${secret.length}). Generate one with: openssl rand -hex 32`,
      );
    }
    if (!env.CORS_ORIGINS) {
      throw new Error(
        'CORS_ORIGINS must be set explicitly in production — the localhost default ' +
          'would leave the API unreachable from the real SPA origin.',
      );
    }
  }

  // Integer settings are checked here rather than left to parseInt, which turns a
  // typo like "8h" into 8 and "eight" into NaN — a NaN grant ceiling would silently
  // disable the clamp it exists to enforce.
  for (const [name, min] of [
    ['PORT', 1],
    ['REFRESH_TOKEN_TTL_DAYS', 1],
    ['SUPPORT_GRANT_MAX_HOURS', 1],
    ['TRUST_PROXY_HOPS', 0],
    ['DB_POOL_MAX', 1],
    ['DB_STATEMENT_TIMEOUT_MS', 100],
    ['WORK_POLL_MS', 500],
    ['SWEEP_INTERVAL_MS', 1000],
  ] as const) {
    const raw = env[name];
    if (raw === undefined || raw === '') continue;
    if (
      typeof raw !== 'string' ||
      !/^\d+$/.test(raw.trim()) ||
      Number(raw) < min
    ) {
      throw new Error(
        `${name} must be a whole number >= ${min} (got "${typeof raw === 'string' ? raw : typeof raw}").`,
      );
    }
  }

  const scheduler = env.SCHEDULER_ENABLED;
  if (
    scheduler !== undefined &&
    scheduler !== '' &&
    !(typeof scheduler === 'string' && ['true', 'false'].includes(scheduler))
  ) {
    throw new Error(
      `SCHEDULER_ENABLED must be "true" or "false" (got "${typeof scheduler === 'string' ? scheduler : typeof scheduler}").`,
    );
  }

  const taxRate = parseNumber(env.TAX_RATE, 0.05);
  if (taxRate < 0 || taxRate >= 1) {
    throw new Error(
      `TAX_RATE must be a fraction between 0 and 1 (got ${taxRate}).`,
    );
  }

  return env;
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV ?? 'development';

  return {
    nodeEnv,
    isProduction: nodeEnv === 'production',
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
    taxRate: parseNumber(process.env.TAX_RATE, 0.05),
    supportGrantMaxHours: parseInt(
      process.env.SUPPORT_GRANT_MAX_HOURS ?? '8',
      10,
    ),
    trustProxyHops: parseInt(process.env.TRUST_PROXY_HOPS ?? '0', 10),
    dbPoolMax: parseInt(process.env.DB_POOL_MAX ?? '10', 10),
    dbStatementTimeoutMs: parseInt(
      process.env.DB_STATEMENT_TIMEOUT_MS ?? '5000',
      10,
    ),
    schedulerEnabled:
      process.env.SCHEDULER_ENABLED !== undefined &&
      process.env.SCHEDULER_ENABLED !== ''
        ? process.env.SCHEDULER_ENABLED === 'true'
        : nodeEnv !== 'test',
    workPollMs: parseInt(process.env.WORK_POLL_MS ?? '5000', 10),
    sweepIntervalMs: parseInt(process.env.SWEEP_INTERVAL_MS ?? '300000', 10),
  };
}

function parseNumber(raw: unknown, fallback: number): number {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}
