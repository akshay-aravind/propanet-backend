import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { TokenService } from '../tokens/token.service';
import { extractBearer } from '../tokens/bearer';
import { AuthenticatedRequest } from '../auth-request';

/**
 * Protects identity-plane routes (membership listing, token exchange, onboarding).
 * Verifies a `propanet-identity` token and attaches the user to the request.
 */
@Injectable()
export class IdentityAuthGuard implements CanActivate {
  constructor(private readonly tokens: TokenService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = extractBearer(req);
    if (!token) throw new UnauthorizedException('Missing bearer token');

    const claims = this.tokens.verifyIdentity(token);
    req.user = { userId: claims.sub, email: claims.email };
    return true;
  }
}
