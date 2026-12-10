import { Controller, Get, Injectable, UseGuards } from '@nestjs/common';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { grantState } from '../platform/support-access.service';

/**
 * Propanet's access to this business's account, as the business sees it.
 *
 * Every support grant Propanet opens into a customer's account — why, against which
 * ticket, read-only or not, until when, and whether a second staff member approved
 * write access — is readable by that customer. Until this existed, the grants were
 * "visible to the tenant" by RLS policy only; no screen or endpoint showed them.
 *
 * The tenant's context reads the rows through the `tenant_read` policy. Which staff
 * member held the grant is not shown (the employee plane is Propanet's), only that
 * Propanet did.
 */
@Injectable()
export class SupportGrantsService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
  ) {}

  async list() {
    const { businessId } = this.context.getRequired();
    const grants = await this.tenantDb.withTenant((tx) =>
      tx.supportAccessGrant.findMany({
        where: { businessId },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: {
          id: true,
          reason: true,
          ticketRef: true,
          readOnly: true,
          expiresAt: true,
          approvedAt: true,
          approvedBy: true,
          createdAt: true,
        },
      }),
    );
    return grants.map(({ approvedBy, ...grant }) => ({
      ...grant,
      state: grantState({ ...grant, approvedBy }),
    }));
  }
}

@Controller('api/v1/support-grants')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class SupportGrantsController {
  constructor(private readonly grants: SupportGrantsService) {}

  // The same authority as reading the team: who can reach this account.
  @Get()
  @RequirePermission('membership.read')
  list() {
    return this.grants.list();
  }
}
