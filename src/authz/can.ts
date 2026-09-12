import { Grant } from './grant';

/**
 * Attributes of the resource being acted on, consulted by layer-2 scope checks.
 * e.g. { amount: 750000, warehouseId: 'kochi' } for an order approval.
 */
export type AuthResource = Record<string, unknown>;

/**
 * The single authorization primitive for the whole codebase.
 *
 *   Layer 1 (RBAC): does any of the membership's roles grant this permission?
 *   Layer 2 (attribute scope): if a resource is supplied and the granting role(s)
 *     carry scope constraints, at least one granting role must admit the resource.
 *     Roles are additive — the most permissive applicable role wins.
 *   Layer 3 (policy: separation of duties, approval chains) is deferred; when it
 *     arrives it composes with — does not replace — this function.
 */
export function can(
  grant: Grant,
  permission: string,
  resource?: AuthResource,
): boolean {
  // Layer 1 — RBAC gate.
  if (!grant.permissions.has(permission)) return false;

  // No resource → nothing to scope against.
  if (!resource) return true;

  // Layer 2 — attribute scope. Only roles that both grant this permission AND carry
  // a scope constrain it. If none carry a scope, the permission is unconstrained.
  const constraining = grant.roleScopes.filter(
    (rs) => rs.permissions.has(permission) && rs.scope !== null,
  );
  if (constraining.length === 0) return true;

  return constraining.some((rs) =>
    scopeAdmits(rs.scope as Record<string, unknown>, resource),
  );
}

/**
 * Does a single role's scope admit the resource? A scope key constrains only when
 * present; an absent key imposes no limit. Extend this as procurement attributes grow.
 */
function scopeAdmits(
  scope: Record<string, unknown>,
  resource: AuthResource,
): boolean {
  // approvalLimit: the resource amount must not exceed the role's ceiling.
  if (
    typeof scope.approvalLimit === 'number' &&
    typeof resource.amount === 'number'
  ) {
    if (resource.amount > scope.approvalLimit) return false;
  }

  // warehouses: the resource's warehouse must be in the allowed list.
  if (Array.isArray(scope.warehouses) && resource.warehouseId !== undefined) {
    if (!scope.warehouses.includes(resource.warehouseId)) return false;
  }

  // costCenters: the resource's cost center must be in the allowed list.
  if (Array.isArray(scope.costCenters) && resource.costCenterId !== undefined) {
    if (!scope.costCenters.includes(resource.costCenterId)) return false;
  }

  return true;
}
