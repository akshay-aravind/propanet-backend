import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Request, Response } from 'express';
import { RequestWithId } from './request-id.middleware';
import type { DescribeCaller } from './caller';

/** Status codes at or above this are server faults rather than client mistakes. */
const SERVER_ERROR_THRESHOLD = 500;

/**
 * The client-facing error body. `message` is always present and always safe to
 * show a user. `details` is optional machine-readable context a client can act on —
 * which basket lines failed a checkout, say — and exists only when a service put it
 * there deliberately: `throw new ConflictException({ message, details: {...} })`.
 */
interface ErrorBody {
  message: string;
  error?: string;
  details?: Record<string, unknown>;
}

/**
 * The single exit point for every error leaving the API.
 *
 * Two jobs, and they pull in opposite directions:
 *   - the CLIENT gets a stable, predictable shape and nothing it should not see:
 *     no stack traces, no SQL, no Prisma error text, no hint about which table
 *     exists. Anything unrecognised becomes a flat 500 "Internal server error".
 *   - the OPERATOR gets everything: the real error, its stack, and the request id
 *     that ties it to the access log line the user can quote from their response.
 *
 * Without this filter an unmapped Prisma error surfaces to the caller verbatim,
 * which is how database schemas end up in bug reports.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('HTTP');

  constructor(private readonly describeCaller: DescribeCaller = () => '-') {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request & RequestWithId>();

    const { status, body } = this.translate(exception);
    const caller = this.describeCaller();

    // Logged by path, not URL: query strings carry search terms, which are a tenant's
    // own data (the access log makes the same choice).
    // 5xx is our bug; 4xx is the caller's. Only the former deserves a stack.
    // Compared against a plain number, not the HttpStatus enum: `status` is a
    // numeric status code from any source, and an ordering comparison against an
    // enum member is the kind of thing that quietly stops meaning what it says.
    if (status >= SERVER_ERROR_THRESHOLD) {
      this.logger.error(
        `${request.method} ${request.path} → ${status} [${request.id ?? '-'}] ${caller}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    } else {
      this.logger.warn(
        `${request.method} ${request.path} → ${status} [${request.id ?? '-'}] ${caller} ${body.message}`,
      );
    }

    response.status(status).json({
      ...body,
      statusCode: status,
      path: request.url,
      timestamp: new Date().toISOString(),
      // Echoed so a user can quote it in a support ticket and an operator can find
      // the exact log line — the only detail we deliberately leak about a 500.
      requestId: request.id,
    });
  }

  private translate(exception: unknown): { status: number; body: ErrorBody } {
    // Nest's own exceptions already carry a deliberate, safe message.
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();

      if (typeof response === 'string') {
        return { status, body: { message: response } };
      }
      const { message, error, details } = response as {
        message?: string | string[];
        error?: string;
        details?: unknown;
      };
      return {
        status,
        body: {
          message: Array.isArray(message)
            ? message.join(', ')
            : (message ?? exception.message),
          error,
          // Only the `details` key crosses, and only as a plain object. Anything
          // else a thrower attached stays server-side, so passing an arbitrary
          // object to an exception can never widen what a client receives.
          ...(isPlainObject(details) ? { details } : {}),
        },
      };
    }

    // Prisma errors that a service failed to translate. These are mapped here as a
    // backstop so the caller never sees a raw driver message; a service that cares
    // about the distinction (e.g. which unique constraint) should still catch it
    // locally and throw a specific exception with a useful message.
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      return this.translatePrisma(exception);
    }

    // The database could not be reached at all (down, restarting, refusing
    // connections). That is an outage, not our bug: a 503 tells the client and the
    // load balancer to retry, where a 500 would say the request itself was wrong.
    if (exception instanceof Prisma.PrismaClientInitializationError) {
      return UNAVAILABLE;
    }

    if (exception instanceof Prisma.PrismaClientValidationError) {
      // A malformed query is our bug, not the caller's — do not echo the detail.
      return {
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        body: { message: 'Internal server error' },
      };
    }

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: { message: 'Internal server error' },
    };
  }

  private translatePrisma(error: Prisma.PrismaClientKnownRequestError): {
    status: number;
    body: ErrorBody;
  } {
    if (isDatabaseUnavailable(error)) return UNAVAILABLE;
    switch (error.code) {
      case 'P2002': // unique constraint violation
        return {
          status: HttpStatus.CONFLICT,
          body: { message: 'That record already exists', error: 'Conflict' },
        };
      case 'P2025': // record required but not found
        return {
          status: HttpStatus.NOT_FOUND,
          body: { message: 'Not found', error: 'Not Found' },
        };
      case 'P2034': // write conflict / serialization failure — safe to retry
        return {
          status: HttpStatus.CONFLICT,
          body: {
            message: 'The record was changed by another request. Try again.',
            error: 'Conflict',
          },
        };
      case 'P2003': // foreign key constraint violation
        return {
          status: HttpStatus.BAD_REQUEST,
          body: {
            message: 'That operation references something that does not exist',
            error: 'Bad Request',
          },
        };
      // The database gave up on the request rather than failing it: no pooled
      // connection came free (P2024), the transaction outran its limit (P2028), or
      // Postgres cancelled a statement at statement_timeout (57014, which reaches us
      // wrapped in whatever code the driver adapter chose). Retrying later, or with
      // a narrower search, can succeed — a 500 would say the opposite.
      case 'P2024':
      case 'P2028':
        return TOO_SLOW;
      default:
        if (postgresCode(error) === '57014') return TOO_SLOW;
        return {
          status: HttpStatus.INTERNAL_SERVER_ERROR,
          body: { message: 'Internal server error' },
        };
    }
  }
}

/**
 * The database is unreachable or refusing work: Prisma's connection codes, the pg
 * driver adapter's connection failure kinds, and Postgres' own connection-exception
 * SQLSTATEs (class 08, admin shutdown / cannot connect now, too many connections).
 */
const UNAVAILABLE_CODES = new Set([
  'P1000',
  'P1001',
  'P1002',
  'P1008',
  'P1017',
]);
const UNAVAILABLE_KINDS = new Set([
  'DatabaseNotReachable',
  'DatabaseDoesNotExist',
  'DatabaseAccessDenied',
  'AuthenticationFailed',
  'ConnectionClosed',
  'SocketTimeout',
  'TooManyConnections',
]);
const UNAVAILABLE_SQLSTATE = /^(08|57P0[123]|53300)/;

export function isDatabaseUnavailable(
  error: Prisma.PrismaClientKnownRequestError,
): boolean {
  if (UNAVAILABLE_CODES.has(error.code)) return true;
  const cause = adapterCause(error);
  if (typeof cause?.kind === 'string' && UNAVAILABLE_KINDS.has(cause.kind)) {
    return true;
  }
  return (
    typeof cause?.code === 'string' && UNAVAILABLE_SQLSTATE.test(cause.code)
  );
}

const UNAVAILABLE = {
  status: HttpStatus.SERVICE_UNAVAILABLE,
  body: {
    message: 'Propanet is temporarily unavailable. Try again in a moment.',
    error: 'Service Unavailable',
  },
};

const TOO_SLOW = {
  status: HttpStatus.SERVICE_UNAVAILABLE,
  body: {
    message:
      'That took too long to answer. Try again, or narrow it with a search or filter.',
    error: 'Service Unavailable',
  },
};

/** The driver adapter's description of what went wrong, when it passed one. */
function adapterCause(
  error: Prisma.PrismaClientKnownRequestError,
): { code?: unknown; kind?: unknown } | undefined {
  const meta = error.meta as
    | { driverAdapterError?: { cause?: { code?: unknown; kind?: unknown } } }
    | undefined;
  return meta?.driverAdapterError?.cause;
}

/** The underlying Postgres SQLSTATE, when the driver adapter passed one through. */
function postgresCode(
  error: Prisma.PrismaClientKnownRequestError,
): string | undefined {
  const code = adapterCause(error)?.code;
  return typeof code === 'string' ? code : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}
