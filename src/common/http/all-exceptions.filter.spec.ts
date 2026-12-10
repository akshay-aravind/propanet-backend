import {
  ArgumentsHost,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AllExceptionsFilter } from './all-exceptions.filter';

/** Run the filter against a fake request and capture what the client receives. */
function send(exception: unknown) {
  let status = 0;
  let body: Record<string, unknown> = {};
  const response = {
    status: (code: number) => {
      status = code;
      return response;
    },
    json: (payload: Record<string, unknown>) => {
      body = payload;
    },
  };
  const request = { method: 'POST', path: '/x', url: '/x?q=1', id: 'req-1' };
  const host = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => request,
    }),
  } as unknown as ArgumentsHost;

  new AllExceptionsFilter().catch(exception, host);
  return { status, body };
}

describe('AllExceptionsFilter', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it('passes a deliberate `details` object through to the client', () => {
    const { status, body } = send(
      new ConflictException({
        message: 'Some items are no longer available.',
        details: { productIds: ['p1'] },
      }),
    );
    expect(status).toBe(409);
    expect(body).toMatchObject({
      message: 'Some items are no longer available.',
      details: { productIds: ['p1'] },
      statusCode: 409,
      requestId: 'req-1',
    });
  });

  it('drops every other key a thrower attached', () => {
    const { body } = send(
      new ConflictException({ message: 'No', internalSql: 'SELECT 1' }),
    );
    expect(body).not.toHaveProperty('internalSql');
    expect(body).not.toHaveProperty('details');
  });

  it('joins validation messages into one sentence', () => {
    const { status, body } = send(
      new BadRequestException(['name is required', 'price must be positive']),
    );
    expect(status).toBe(400);
    expect(body.message).toBe('name is required, price must be positive');
  });

  it('never echoes an unknown error', () => {
    const { status, body } = send(new Error('relation "users" does not exist'));
    expect(status).toBe(500);
    expect(body.message).toBe('Internal server error');
    expect(JSON.stringify(body)).not.toContain('users');
  });

  it('reports a cancelled statement as retryable, not as a crash', () => {
    const { status, body } = send(
      new Prisma.PrismaClientKnownRequestError('Database error', {
        code: 'P2039',
        clientVersion: 'test',
        meta: {
          driverAdapterError: {
            cause: {
              code: '57014',
              message: 'canceling statement due to statement timeout',
            },
          },
        },
      }),
    );
    expect(status).toBe(503);
    expect(JSON.stringify(body)).not.toContain('statement timeout');
  });

  it('reports an unreachable database as 503, without its address', () => {
    // The exact shape the pg driver adapter produces for a refused connection
    // (observed against a closed port).
    const { status, body } = send(
      new Prisma.PrismaClientKnownRequestError(
        "Can't reach database server at 10.0.0.5:5432",
        {
          code: 'P1001',
          clientVersion: 'test',
          meta: {
            driverAdapterError: {
              name: 'DriverAdapterError',
              cause: {
                kind: 'DatabaseNotReachable',
                host: '10.0.0.5',
                port: 5432,
              },
            },
          },
        },
      ),
    );
    expect(status).toBe(503);
    expect(body.message).toMatch(/temporarily unavailable/);
    expect(JSON.stringify(body)).not.toContain('10.0.0.5');
  });

  it('treats a connection dropped mid-request as unavailable too', () => {
    const { status } = send(
      new Prisma.PrismaClientKnownRequestError('Database error', {
        code: 'P2010',
        clientVersion: 'test',
        meta: {
          driverAdapterError: {
            cause: { code: '57P01', message: 'terminating' },
          },
        },
      }),
    );
    expect(status).toBe(503);
    const init = send(
      new Prisma.PrismaClientInitializationError('boom', 'test'),
    );
    expect(init.status).toBe(503);
  });

  it('maps a unique violation to 409 without the constraint name', () => {
    const { status, body } = send(
      new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on the fields: (`email`)',
        { code: 'P2002', clientVersion: 'test' },
      ),
    );
    expect(status).toBe(409);
    expect(JSON.stringify(body)).not.toContain('email');
  });
});
