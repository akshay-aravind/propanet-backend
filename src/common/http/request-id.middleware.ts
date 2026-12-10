import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';

export interface RequestWithId {
  id?: string;
}

/** Response header carrying the id, so a browser/proxy trace can be correlated too. */
export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Stamps every request with an id and echoes it back.
 *
 * An inbound `x-request-id` is honoured so a trace started at the load balancer or
 * the SPA survives into our logs; otherwise we mint one. The value is bounded and
 * stripped of anything but url-safe characters before it is trusted — it ends up in
 * log lines and a response header, and an attacker-controlled string in either is
 * how log injection and header splitting happen.
 */
@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: Request & RequestWithId, res: Response, next: NextFunction): void {
    req.id = sanitize(req.headers[REQUEST_ID_HEADER]) ?? randomUUID();
    res.setHeader(REQUEST_ID_HEADER, req.id);
    next();
  }
}

const MAX_LENGTH = 64;
const SAFE_CHARS = /^[A-Za-z0-9._-]+$/;

function sanitize(raw: string | string[] | undefined): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;
  const trimmed = value.trim().slice(0, MAX_LENGTH);
  return SAFE_CHARS.test(trimmed) ? trimmed : null;
}
