import { CanActivate, Injectable, UnauthorizedException } from '@nestjs/common';
import { TenantContextService } from '../../tenant/tenant-context.service';

/**
 * Defense-in-depth for tenant routes: asserts a tenant context was established by
 * TenantContextMiddleware. If a controller is mounted without the middleware wired,
 * this fails closed instead of silently running unscoped.
 */
@Injectable()
export class TenantAuthGuard implements CanActivate {
  constructor(private readonly context: TenantContextService) {}

  canActivate(): boolean {
    if (!this.context.get()) {
      throw new UnauthorizedException('Missing tenant context');
    }
    return true;
  }
}
