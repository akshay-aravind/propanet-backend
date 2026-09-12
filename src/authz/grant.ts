/**
 * A resolved authorization grant for one membership. Built by AuthzService from
 * membership → roles → permissions (+ scope) and cached per (membership, permsVersion).
 *
 * The grant is the ONLY input to can(). Roles and permission strings never appear at
 * a call site — code asks `can(grant, 'product.create', resource?)`, never
 * `if (role === 'admin')`.
 */
export interface Grant {
  membershipId: string;
  businessId: string;
  permsVersion: number;

  /** Union of every permission code across the membership's roles — the RBAC gate. */
  permissions: ReadonlySet<string>;

  /** Per-role permission sets + attribute scope — the layer-2 seam (see can.ts). */
  roleScopes: ReadonlyArray<RoleScope>;
}

export interface RoleScope {
  permissions: ReadonlySet<string>;
  /** e.g. { approvalLimit: 500000, warehouses: ["kochi"], costCenters: ["cc-1"] } */
  scope: Record<string, unknown> | null;
}
