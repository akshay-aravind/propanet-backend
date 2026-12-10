import { Injectable } from '@nestjs/common';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { AuthzService } from '../authz/authz.service';

/**
 * The team inside ONE business, as that business sees it.
 *
 * Read-only by design. Propanet is a closed marketplace: staff create every user and
 * grant every role (see PlatformProvisioningService), so nothing on this plane
 * mutates a membership. What remains is enforced structurally — the read goes through
 * withTenant(), so RLS confines it to the caller's business and the controller never
 * sees or trusts a business id.
 */
@Injectable()
export class MembershipsService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly authz: AuthzService,
  ) {}

  /**
   * The caller's own membership: which roles they hold here and the permissions those
   * add up to — the tenant-plane twin of `GET /platform/v1/auth/me`.
   *
   * The SPA uses it to show only what this person can actually do. That is
   * presentation, not a control: every route still asserts its own permission. It
   * exists because without it the client had only the business's capabilities to go
   * on, so a Warehouse user landed on a dashboard that 403'd and saw a Billing tab
   * that could never open.
   *
   * Read from the same grant the guards evaluate, so the two cannot disagree.
   */
  async me() {
    const { membershipId, businessId, userId } = this.context.getRequired();
    const grant = await this.authz.getGrant();
    const roles = await this.tenantDb.withTenant((tx) =>
      tx.membershipRole.findMany({
        where: { membershipId, businessId },
        select: { role: { select: { name: true } } },
        orderBy: { role: { name: 'asc' } },
      }),
    );

    return {
      userId,
      businessId,
      membershipId,
      roles: roles.map((r) => r.role.name),
      permissions: [...grant.permissions].sort(),
    };
  }

  /** List the members of the caller's business. */
  async listMembers() {
    const businessId = this.context.getRequired().businessId;
    return this.tenantDb.withTenant((tx) =>
      tx.membership.findMany({
        // Explicit tenant filter + RLS backstop.
        where: { businessId },
        select: {
          id: true,
          status: true,
          createdAt: true,
          user: { select: { email: true, name: true } },
          roles: { select: { role: { select: { name: true } } } },
        },
        orderBy: { createdAt: 'asc' },
      }),
    );
  }
}
