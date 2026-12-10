import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { refreshAvailability } from '../sourcing/sourcing';
import { CreateSupportGrantDto } from './dto/create-support-grant.dto';
import { ActAsProductDto } from './dto/act-as-product.dto';

export const GRANT_FIELDS = {
  id: true,
  employeeId: true,
  businessId: true,
  reason: true,
  ticketRef: true,
  readOnly: true,
  expiresAt: true,
  approvedBy: true,
  approvedAt: true,
  createdAt: true,
} satisfies Prisma.SupportAccessGrantSelect;

export type GrantState = 'ACTIVE' | 'PENDING_APPROVAL' | 'EXPIRED';

/**
 * Where a grant stands. A read-only grant is active from the moment it is opened; a
 * write grant only once a second staff member has approved it. Either lapses at its
 * expiry — revoking is expiring it early.
 */
export function grantState(grant: {
  readOnly: boolean;
  approvedBy: string | null;
  expiresAt: Date;
}): GrantState {
  if (grant.expiresAt.getTime() <= Date.now()) return 'EXPIRED';
  if (!grant.readOnly && !grant.approvedBy) return 'PENDING_APPROVAL';
  return 'ACTIVE';
}

/**
 * Support access — the ONLY way a Propanet staff member reaches inside a tenant's
 * own records, and the mechanism behind "act on a supplier's behalf".
 *
 * Every property of it is deliberate:
 *   - TIME-BOXED. A grant expires; there is no standing access to a customer's data.
 *   - REASON- AND TICKET-CODED. Someone must say why, against a ticket, before the
 *     door opens.
 *   - READ-ONLY BY DEFAULT. Writing on a tenant's behalf is a separate, explicit ask
 *     — and needs a SECOND staff member's approval before it works. One person
 *     cannot open themselves write access to a customer's account; the database
 *     refuses a self-approval too (support_access_grants_four_eyes).
 *   - VISIBLE TO THE CUSTOMER. The tenant reads its own grants
 *     (GET /api/v1/support-grants), and every action lands in its audit rows with
 *     actor_type=employee and on_behalf_of set.
 *
 * A staff member never receives a Membership (rule 8): they act THROUGH a grant,
 * they do not become a member of the business.
 */
@Injectable()
export class SupportAccessService {
  private readonly logger = new Logger(SupportAccessService.name);

  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Open a support grant into a business.
   *
   * The requested duration is clamped to the configured maximum rather than
   * rejected: the point is that nobody can hold access for a week, and silently
   * shortening an over-long request achieves that without making staff re-submit a
   * form mid-incident.
   */
  async create(dto: CreateSupportGrantDto) {
    const { employeeId } = this.context.getRequired();
    const maxHours = this.config.get<number>('supportGrantMaxHours') ?? 8;
    const hours = Math.min(dto.durationHours ?? 1, maxHours);

    return this.platformDb.withPlatform(async (tx) => {
      const business = await tx.business.findUnique({
        where: { id: dto.businessId },
        select: { id: true, name: true, slug: true },
      });
      if (!business) throw new NotFoundException('Business not found');

      const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000);

      const grant = await tx.supportAccessGrant.create({
        data: {
          employeeId,
          businessId: business.id,
          reason: dto.reason,
          ticketRef: dto.ticketRef,
          readOnly: dto.readOnly ?? true,
          expiresAt,
        },
        select: GRANT_FIELDS,
      });

      // Written into the TENANT's audit feed, not just ours. A customer must be
      // able to see that Propanet opened access to their account.
      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: business.id,
        onBehalfOf: business.id,
        action: 'support.grant_open',
        resource: 'support_access_grant',
        resourceId: grant.id,
        after: {
          reason: grant.reason,
          ticketRef: grant.ticketRef,
          readOnly: grant.readOnly,
          expiresAt: grant.expiresAt.toISOString(),
        },
      });

      // Ids, not emails or names: the log line names the actor the way every other
      // line does (common/http/caller.ts).
      this.logger.warn(
        `Support access opened: staff=${employeeId} → business=${business.id} ` +
          `(${grant.readOnly ? 'read-only' : 'READ-WRITE, pending approval'}, ` +
          `ticket ${grant.ticketRef}, expires ${grant.expiresAt.toISOString()})`,
      );

      return {
        ...grant,
        businessName: business.name,
        state: grantState(grant),
      };
    });
  }

  /**
   * Approve another staff member's write grant — the second pair of eyes. Refused
   * for your own request, for a read-only grant (nothing to approve), and for one
   * already approved or expired. Compare-and-set on `approved_by IS NULL`, so two
   * approvers at once record one approval.
   */
  async approve(id: string) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const grant = await tx.supportAccessGrant.findUnique({
        where: { id },
        select: GRANT_FIELDS,
      });
      if (!grant) throw new NotFoundException('Grant not found');
      if (grant.employeeId === employeeId) {
        throw new ForbiddenException(
          'Write access must be approved by someone other than the person who asked for it.',
        );
      }
      if (grant.readOnly) {
        throw new BadRequestException('A read-only grant needs no approval');
      }
      if (grant.expiresAt.getTime() <= Date.now()) {
        throw new BadRequestException('This grant has expired');
      }

      const { count } = await tx.supportAccessGrant.updateMany({
        where: { id, approvedBy: null },
        data: { approvedBy: employeeId, approvedAt: new Date() },
      });
      if (count !== 1) {
        throw new ConflictException('This grant has already been approved');
      }
      const approved = await tx.supportAccessGrant.findUniqueOrThrow({
        where: { id },
        select: GRANT_FIELDS,
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: grant.businessId,
        onBehalfOf: grant.businessId,
        action: 'support.grant_approve',
        resource: 'support_access_grant',
        resourceId: id,
        after: {
          requestedBy: grant.employeeId,
          ticketRef: grant.ticketRef,
          expiresAt: grant.expiresAt.toISOString(),
        },
      });
      this.logger.warn(
        `Write grant ${id} for business=${grant.businessId} approved by staff=${employeeId} (ticket ${grant.ticketRef})`,
      );
      return { ...approved, state: grantState(approved) };
    });
  }

  /** Grants opened against a business, newest first. */
  async listForBusiness(businessId: string) {
    const grants = await this.platformDb.withPlatform((tx) =>
      tx.supportAccessGrant.findMany({
        where: { businessId },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          ...GRANT_FIELDS,
          employee: { select: { email: true } },
        },
      }),
    );
    return grants.map((grant) => ({ ...grant, state: grantState(grant) }));
  }

  /** Write grants waiting for a second staff member, across every business. */
  async listPendingApprovals() {
    const grants = await this.platformDb.withPlatform((tx) =>
      tx.supportAccessGrant.findMany({
        where: {
          readOnly: false,
          approvedBy: null,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
        select: {
          ...GRANT_FIELDS,
          employee: { select: { email: true } },
          business: { select: { name: true } },
        },
      }),
    );
    return grants.map((grant) => ({ ...grant, state: grantState(grant) }));
  }

  /** End a grant early. Expiry is the backstop; this is the explicit "done". */
  async revoke(id: string) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const grant = await tx.supportAccessGrant.findUnique({
        where: { id },
        select: GRANT_FIELDS,
      });
      if (!grant) throw new NotFoundException('Grant not found');

      // Expiring it in the past rather than deleting: the record that access was
      // held has to survive the access ending.
      const revoked = await tx.supportAccessGrant.update({
        where: { id },
        data: { expiresAt: new Date() },
        select: GRANT_FIELDS,
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: grant.businessId,
        onBehalfOf: grant.businessId,
        action: 'support.grant_revoke',
        resource: 'support_access_grant',
        resourceId: id,
      });

      return revoked;
    });
  }

  // ── Acting on a tenant's behalf ────────────────────────────────────────────

  /**
   * Correct a supplier's price or stock on one of its products, under an active
   * write grant.
   *
   * This is the "Propanet can act on a supplier's behalf" capability, implemented the
   * way the architecture requires: the work runs in the SUPPLIER's tenant scope (so
   * ordinary tenant RLS applies and staff gain no special reach), but the audit row
   * records an employee acting on_behalf_of that business — never a silent
   * cross-tenant write. Update only: products come from approved product requests.
   */
  async upsertProductAsSupplier(dto: ActAsProductDto) {
    const { employeeId } = this.context.getRequired();
    const grant = await this.requireWriteGrant(dto.businessId);
    if (dto.price === undefined && dto.stock === undefined) {
      throw new BadRequestException(
        'Send a new price, a new stock level, or both',
      );
    }

    return this.platformDb.withSupportGrant(dto.businessId, async (tx) => {
      const existing = await tx.product.findFirst({
        where: { id: dto.productId, businessId: dto.businessId },
        select: { id: true, name: true, price: true, stock: true },
      });
      if (!existing) throw new NotFoundException('Product not found');

      const product = await tx.product.update({
        where: { id: existing.id },
        data: { price: dto.price, stock: dto.stock },
        select: PRODUCT_RESULT,
      });

      // A changed stock figure moves the availability of whatever catalogue product
      // this offer supplies. The grant's transaction carries the platform actor, so
      // Propanet's catalogue is writable here.
      await refreshAvailability(tx, [product.catalogProductId]);

      const { catalogProductId: _sourcing, ...offer } = product;
      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: dto.businessId,
        onBehalfOf: dto.businessId,
        action: 'product.update',
        resource: 'product',
        resourceId: product.id,
        before: existing,
        after: offer,
      });

      this.logger.warn(
        `Staff ${employeeId} updated product ${product.id} on behalf of ` +
          `${dto.businessId} (ticket ${grant.ticketRef})`,
      );

      return offer;
    });
  }

  /**
   * The active, approved, non-expired write grant this staff member holds for a
   * business — or 403. Checked on every act-as call rather than once at the start of
   * a session, so a grant expiring mid-session stops the next write, and a grant
   * nobody else approved never starts one.
   */
  private async requireWriteGrant(businessId: string) {
    const { employeeId } = this.context.getRequired();

    const grant = await this.platformDb.withPlatform((tx) =>
      tx.supportAccessGrant.findFirst({
        where: {
          employeeId,
          businessId,
          readOnly: false,
          approvedBy: { not: null },
          expiresAt: { gt: new Date() },
        },
        orderBy: { expiresAt: 'desc' },
        select: GRANT_FIELDS,
      }),
    );

    if (!grant) {
      throw new ForbiddenException(
        'No approved write grant for this business. Open one, and have another staff member approve it.',
      );
    }
    return grant;
  }
}

const PRODUCT_RESULT = {
  id: true,
  name: true,
  sku: true,
  category: true,
  price: true,
  stock: true,
  status: true,
  listed: true,
  catalogProductId: true,
} satisfies Prisma.ProductSelect;
