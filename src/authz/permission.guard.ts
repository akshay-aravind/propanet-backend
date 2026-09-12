import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthzService } from './authz.service';
import { REQUIRE_PERMISSION_KEY } from './require-permission.decorator';

/**
 * Enforces the @RequirePermission() coarse RBAC gate for a route. Assumes the
 * tenant context has already been established by TenantContextMiddleware — this
 * guard only runs on the tenant API. Resource-level (layer-2) checks stay in the
 * service, where the resource is actually loaded.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authz: AuthzService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const permission = this.reflector.getAllAndOverride<string | undefined>(
      REQUIRE_PERMISSION_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );

    // No permission declared → nothing for this guard to enforce.
    if (!permission) return true;

    if (!(await this.authz.can(permission))) {
      throw new ForbiddenException('Insufficient permissions');
    }
    return true;
  }
}
