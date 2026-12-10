import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable, tap } from 'rxjs';
import { RequestWithId } from './request-id.middleware';
import type { DescribeCaller } from './caller';

// Paths that would otherwise flood the log with no information: the load balancer
// hits health every few seconds.
const QUIET_PATHS = new Set(['/health', '/health/live', '/health/ready']);

// Requests slower than this are logged at warn even when they succeed, so a
// degrading endpoint shows up before it starts failing.
const SLOW_REQUEST_MS = 1_000;

/**
 * One structured log line per request: method, path, status, duration, request id,
 * and the caller (business + user, or staff member).
 *
 * Deliberately logs no request body and no query string — bodies carry passwords and
 * tokens, and query strings carry search terms that are a tenant's own data. The
 * request id is the join key: if you need the detail behind a line, it is in the
 * error log the exceptions filter wrote under the same id.
 */
@Injectable()
export class AccessLogInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  constructor(private readonly describeCaller: DescribeCaller = () => '-') {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request & RequestWithId>();

    if (QUIET_PATHS.has(req.path)) return next.handle();

    const startedAt = Date.now();

    return next.handle().pipe(
      tap({
        // Errors are logged by AllExceptionsFilter, which has the status code and
        // the stack; logging them here too would double every failure.
        next: () => this.log(req, http.getResponse<Response>(), startedAt),
      }),
    );
  }

  private log(
    req: Request & RequestWithId,
    res: Response,
    startedAt: number,
  ): void {
    const duration = Date.now() - startedAt;
    const line = `${req.method} ${req.path} → ${res.statusCode} ${duration}ms [${req.id ?? '-'}] ${this.describeCaller()}`;

    if (duration >= SLOW_REQUEST_MS) {
      this.logger.warn(`${line} SLOW`);
      return;
    }
    this.logger.log(line);
  }
}
