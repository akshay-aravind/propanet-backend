import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as crypto from 'node:crypto';
import { TenantDbService } from '../tenant/tenant-db.service';
import { AuditService } from '../common/audit/audit.service';
import { CreateBusinessDto } from './dto/create-business.dto';
import { slugify } from '../common/slug';

// The system role every business owner is bootstrapped with. Seeded as a template
// (businessId = null) — see prisma/seed.ts.
const OWNER_ROLE_NAME = 'Owner';

/**
 * Onboarding. Creating a business is an identity-plane action — it happens before
 * the caller has a tenant token — so it runs under runWithBusiness() with a freshly
 * generated id, which sets app.business_id so the business + owner membership INSERTs
 * satisfy their RLS WITH CHECK clauses. Business, membership and owner-role grant are
 * created together in one transaction.
 */
@Injectable()
export class BusinessesService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly audit: AuditService,
  ) {}

  async createBusiness(userId: string, dto: CreateBusinessDto) {
    const businessId = crypto.randomUUID();
    const slug = dto.slug ?? slugify(dto.name);

    try {
      return await this.tenantDb.runWithBusiness(businessId, async (tx) => {
        const business = await tx.business.create({
          data: {
            id: businessId,
            name: dto.name,
            slug,
            canBuy: dto.canBuy ?? false,
            canSell: dto.canSell ?? false,
            status: 'ACTIVE',
          },
          select: {
            id: true,
            name: true,
            slug: true,
            canBuy: true,
            canSell: true,
          },
        });

        const membership = await tx.membership.create({
          data: { userId, businessId, status: 'ACTIVE' },
          select: { id: true },
        });

        const ownerRole = await tx.role.findFirst({
          where: { name: OWNER_ROLE_NAME, businessId: null },
          select: { id: true },
        });
        if (!ownerRole) {
          // The template seed hasn't run — a deployment/config error, not user error.
          throw new InternalServerErrorException(
            'Owner role template missing — run the permission/role seed.',
          );
        }

        await tx.membershipRole.create({
          data: {
            membershipId: membership.id,
            roleId: ownerRole.id,
            businessId,
          },
        });

        await this.audit.record(tx, {
          actorType: 'user',
          actorId: userId,
          businessId,
          action: 'business.create',
          resource: 'business',
          resourceId: businessId,
          after: { name: business.name, slug: business.slug },
        });

        return { business, membershipId: membership.id };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('A business with that slug already exists');
      }
      throw error;
    }
  }
}
