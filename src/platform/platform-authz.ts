import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PlatformContextService } from '../tenant/platform-context.service';

export const REQUIRE_PLATFORM_PERMISSION_KEY = 'require_platform_permission';
export const ANY_STAFF_KEY = 'any_staff';

/**
 * Declares the platform permission a staff route requires.
 *
 *   @RequirePlatformPermission('platform.order.manage')
 *
 * Deliberately a separate decorator from the tenant-plane @RequirePermission rather
 * than a shared one with a flag. The two planes have separate permission
 * catalogues, separate role tables and separate tokens; a single decorator would
 * make it possible to typo a tenant permission code onto a staff route and have it
 * silently never match — or, worse, match.
 */
export const RequirePlatformPermission = (permission: string) =>
  SetMetadata(REQUIRE_PLATFORM_PERMISSION_KEY, permission);

/**
 * Declares, deliberately, that a staff route needs no permission beyond being a
 * signed-in staff member (the staff member's own profile). PlatformPermissionGuard
 * fails closed on a route that declares neither this nor a permission.
 */
export const AnyStaff = () => SetMetadata(ANY_STAFF_KEY, true);

/**
 * Enforces @RequirePlatformPermission. Permissions were resolved from the database
 * once, by PlatformContextMiddleware, into the request's platform context — so a
 * revoked staff role takes effect on that staff member's next request, exactly as
 * permsVersion does for tenants.
 */
@Injectable()
export class PlatformPermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly context: PlatformContextService,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const targets = [ctx.getHandler(), ctx.getClass()];
    const permission = this.reflector.getAllAndOverride<string | undefined>(
      REQUIRE_PLATFORM_PERMISSION_KEY,
      targets,
    );
    // Fail closed: a staff route must say what it needs, or say (with @AnyStaff)
    // that it needs nothing. Each staff account can see every tenant, so a route
    // left open by a forgotten decorator is open to every role, Support included.
    if (!permission) {
      if (this.reflector.getAllAndOverride<boolean>(ANY_STAFF_KEY, targets)) {
        return true;
      }
      throw new ForbiddenException('Insufficient permissions');
    }

    const platform = this.context.get();
    if (!platform) {
      // The middleware did not run — fail closed rather than treat "no context" as
      // "no restriction".
      throw new ForbiddenException('Insufficient permissions');
    }

    if (!platform.permissions.has(permission)) {
      throw new ForbiddenException('Insufficient permissions');
    }
    return true;
  }
}
