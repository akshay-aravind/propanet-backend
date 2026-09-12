import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { AuthenticatedRequest, IdentityPrincipal } from '../auth-request';

/** Injects the identity principal attached by IdentityAuthGuard. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): IdentityPrincipal => {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!req.user) {
      // Should be impossible if IdentityAuthGuard ran — surfaces a wiring mistake.
      throw new Error('CurrentUser used on a route without IdentityAuthGuard');
    }
    return req.user;
  },
);
