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
 * Protects the platform (staff) API. Verifies a `propanet-platform` token. The
 * platform plane shares no token audience with tenant users, so a customer token
 * can never reach these routes.
 */
@Injectable()
export class PlatformAuthGuard implements CanActivate {
  constructor(private readonly tokens: TokenService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = extractBearer(req);
    if (!token) throw new UnauthorizedException('Missing bearer token');

    const claims = this.tokens.verifyPlatform(token);
    req.employee = { employeeId: claims.sub, email: claims.email };
    return true;
  }
}
