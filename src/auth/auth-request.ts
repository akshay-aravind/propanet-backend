import { Request } from 'express';

/** The authenticated principal attached to a request by the identity/platform guards. */
export interface IdentityPrincipal {
  userId: string;
  email: string;
}

export interface PlatformPrincipal {
  employeeId: string;
  email: string;
}

export interface AuthenticatedRequest extends Request {
  user?: IdentityPrincipal;
  employee?: PlatformPrincipal;
}
