import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthzService } from './authz.service';
import {
  ANY_MEMBER_KEY,
  REQUIRE_PERMISSION_KEY,
} from './require-permission.decorator';

/**
 * Enforces the @RequirePermission() coarse RBAC gate for a route. Assumes the
 * tenant context has already been established by TenantContextMiddleware — this
 * guard only runs on the tenant API. Resource-level (layer-2) checks stay in the
 * service, where the resource is actually loaded.
 *
 * Fails CLOSED. A route behind this guard must declare either the permission it
 * needs or, explicitly, @AnyMember(). One that declares neither is refused: the
 * alternative — treating "no permission declared" as "no restriction" — made every
 * new route open to every member of the business until someone noticed.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  private readonly logger = new Logger(PermissionGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly authz: AuthzService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    const permission = this.reflector.getAllAndOverride<string | undefined>(
      REQUIRE_PERMISSION_KEY,
      targets,
    );

    if (!permission) {
      if (this.reflector.getAllAndOverride<boolean>(ANY_MEMBER_KEY, targets)) {
        return true;
      }
      this.logger.error(
        `Route ${ctx.getClass().name}.${ctx.getHandler().name} declares no permission — refused`,
      );
      throw new ForbiddenException('Insufficient permissions');
    }

    if (!(await this.authz.can(permission))) {
      throw new ForbiddenException('Insufficient permissions');
    }
    return true;
  }
}
