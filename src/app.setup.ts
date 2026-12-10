import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { AllExceptionsFilter } from './common/http/all-exceptions.filter';
import { AccessLogInterceptor } from './common/http/access-log.interceptor';
import { REQUEST_ID_HEADER } from './common/http/request-id.middleware';
import { callerDescriber } from './common/http/caller';
import { TenantContextService } from './tenant/tenant-context.service';
import { PlatformContextService } from './tenant/platform-context.service';

/**
 * Everything that makes the HTTP surface behave the way it does in production:
 * security headers, proxy trust, CORS, validation, the error envelope, access logs.
 *
 * One function, called by main.ts AND by the e2e suite, so the tests exercise the
 * same pipeline customers hit. When the suite configured its own ValidationPipe and
 * skipped the exception filter, it could pass against behaviour production does not
 * have.
 */
export function configureApp(app: NestExpressApplication): void {
  const config = app.get(ConfigService);

  // Security headers.
  app.use(helmet());

  // Behind a load balancer every request arrives from the proxy's address. Without
  // this, the per-IP throttle treats the whole customer base as one client — login
  // limits trip for everyone at once — and logs record the proxy, not the caller.
  // Configured as a hop count, never `true`: trusting every X-Forwarded-For hop lets
  // a client spoof its own address and walk around the rate limit.
  const trustProxyHops = config.get<number>('trustProxyHops') ?? 0;
  if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops);

  // Browser SPA access. Origins are an explicit allow-list from config (default: the
  // Vite dev server). Auth is Bearer-token, so we don't enable credentialed cookies.
  app.enableCors({
    origin: config.get<string[]>('corsOrigins'),
    // PUT is used by the idempotent routes (basket line quantity, fulfilment record);
    // leaving it out makes the browser's preflight reject them outright.
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', REQUEST_ID_HEADER],
    // So the SPA can read the id back and show it in an error report.
    exposedHeaders: [REQUEST_ID_HEADER],
  });

  // Validate and shape every request body/query/param before it reaches a handler.
  // whitelist + forbidNonWhitelisted strip/deny unexpected fields; transform enables
  // DTO type coercion (e.g. numeric query params).
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  // Single exit point for errors: nothing internal reaches a client. Both log lines
  // name the caller, so "who was this, for which business?" is answerable for reads
  // too — the audit log only records writes.
  const describeCaller = callerDescriber(
    app.get(TenantContextService),
    app.get(PlatformContextService),
  );
  app.useGlobalFilters(new AllExceptionsFilter(describeCaller));
  app.useGlobalInterceptors(new AccessLogInterceptor(describeCaller));
}
