import { Request } from 'express';

/** Extract a Bearer token from the Authorization header, or null. */
export function extractBearer(req: Request): string | null {
  const header = req.headers['authorization'];
  if (!header || typeof header !== 'string') return null;
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return null;
  return token.trim();
}
