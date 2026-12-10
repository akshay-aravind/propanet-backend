import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { AuditService } from '../common/audit/audit.service';
import { UpdateBusinessDto } from './dto/update-business.dto';

// The tenant's own view of itself. `canBuy`/`canSell`/`status` are readable (the UI
// needs them to choose a workspace) but not writable here — see UpdateBusinessDto.
const BUSINESS_FIELDS = {
  id: true,
  name: true,
  slug: true,
  legalName: true,
  taxId: true,
  contactEmail: true,
  contactPhone: true,
  addressLine1: true,
  addressLine2: true,
  city: true,
  country: true,
  postalCode: true,
  canBuy: true,
  canSell: true,
  status: true,
  createdAt: true,
} satisfies Prisma.BusinessSelect;

/**
 * A tenant's view of itself: read the trading profile, edit the parts a customer is
 * allowed to edit.
 *
 * Creating a business does NOT live here. Propanet onboards its own customers — see
 * PlatformProvisioningService — so on this plane a business is something that already
 * exists by the time anyone can authenticate against it.
 */
@Injectable()
export class BusinessesService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The caller's own business. No id parameter, by design — the business comes from
   * the tenant token, so there is no `/businesses/:id` for a tenant to probe.
   */
  async getOwn() {
    const businessId = this.context.getRequired().businessId;

    const business = await this.tenantDb.withTenant((tx) =>
      tx.business.findFirst({
        where: { id: businessId },
        select: BUSINESS_FIELDS,
      }),
    );
    if (!business) throw new NotFoundException('Business not found');
    return business;
  }

  /**
   * Update the trading profile. Capability and standing are deliberately not
   * updatable here (see UpdateBusinessDto) — a tenant cannot grant itself the right
   * to sell, or lift its own suspension.
   */
  async updateOwn(dto: UpdateBusinessDto) {
    const businessId = this.context.getRequired().businessId;

    return this.tenantDb.withTenant(async (tx) => {
      const before = await tx.business.findFirst({
        where: { id: businessId },
        select: BUSINESS_FIELDS,
      });
      if (!before) throw new NotFoundException('Business not found');

      const business = await tx.business.update({
        where: { id: businessId },
        data: dto,
        select: BUSINESS_FIELDS,
      });

      await this.audit.logTenantAction(tx, {
        action: 'business.update',
        resource: 'business',
        resourceId: businessId,
        before,
        after: business,
      });

      return business;
    });
  }
}
