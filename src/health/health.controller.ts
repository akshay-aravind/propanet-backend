import { Controller, Get, HttpCode, HttpStatus } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { HealthService } from './health.service';

/**
 * Liveness and readiness for the orchestrator. Unauthenticated by necessity — a
 * load balancer has no credentials — so these endpoints reveal nothing beyond
 * up/down. No version, no dependency detail, no error text: a health endpoint is
 * the most-probed URL on the internet.
 *
 * Throttling is skipped: a health check being rate-limited during an incident is
 * exactly when you need it to answer.
 */
@Controller('health')
@SkipThrottle()
export class HealthController {
  constructor(private readonly health: HealthService) {}

  /**
   * Liveness — is the process up? Deliberately does NOT touch the database: a
   * failing dependency must not make Kubernetes restart a perfectly healthy
   * process, which would turn a database blip into a crash loop.
   */
  @Get('live')
  @HttpCode(HttpStatus.OK)
  live() {
    return { status: 'ok' };
  }

  /**
   * Readiness — can this instance serve traffic? Checks the database, because an
   * instance that cannot reach Postgres should be taken out of the pool rather
   * than serving 500s.
   */
  @Get('ready')
  ready() {
    return this.health.readiness();
  }

  /** Convenience alias so `/health` alone behaves like a readiness probe. */
  @Get()
  root() {
    return this.health.readiness();
  }
}
