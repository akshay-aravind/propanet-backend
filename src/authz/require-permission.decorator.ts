import { SetMetadata } from '@nestjs/common';

export const REQUIRE_PERMISSION_KEY = 'require_permission';
export const ANY_MEMBER_KEY = 'any_member';

/**
 * Declares the permission a route requires. PermissionGuard reads it and calls
 * can(). The coarse gate lives here; resource-scoped checks (layer 2) are done in
 * the service with AuthzService.assert(code, resource).
 *
 *   @RequirePermission('product.create')
 */
export const RequirePermission = (permission: string) =>
  SetMetadata(REQUIRE_PERMISSION_KEY, permission);

/**
 * Declares, deliberately, that a route needs no permission beyond being a signed-in
 * member — e.g. reading your own roles. PermissionGuard fails CLOSED: a guarded route
 * with neither this nor @RequirePermission is refused, so a forgotten decorator is a
 * 403 in development rather than a route open to every member in production.
 */
export const AnyMember = () => SetMetadata(ANY_MEMBER_KEY, true);
