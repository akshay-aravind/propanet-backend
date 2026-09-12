import { SetMetadata } from '@nestjs/common';

export const REQUIRE_PERMISSION_KEY = 'require_permission';

/**
 * Declares the permission a route requires. PermissionGuard reads it and calls
 * can(). The coarse gate lives here; resource-scoped checks (layer 2) are done in
 * the service with AuthzService.assert(code, resource).
 *
 *   @RequirePermission('product.create')
 */
export const RequirePermission = (permission: string) =>
  SetMetadata(REQUIRE_PERMISSION_KEY, permission);
