import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, ProductRequestStatus } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { requireCapability } from '../tenant/capabilities';
import { AuditService } from '../common/audit/audit.service';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import {
  CreateProductRequestDto,
  ListProductRequestsQueryDto,
} from './dto/product-request.dto';

const PAGE_SIZES = { default: 20, max: 100 };

/**
 * What a supplier reads about its own request. Listed field by field: the request row
 * also holds Propanet's decision — which catalogue product the offer supplies, and
 * which staff member decided — and neither is the supplier's (CLAUDE.md rule 11).
 */
export const SUPPLIER_REQUEST_FIELDS = {
  id: true,
  name: true,
  sku: true,
  category: true,
  description: true,
  unit: true,
  brand: true,
  packSize: true,
  gtin: true,
  price: true,
  stock: true,
  minOrderQuantity: true,
  leadTimeDays: true,
  note: true,
  status: true,
  offerId: true,
  decisionNote: true,
  decidedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ProductRequestSelect;

type SupplierRequestRow = Prisma.ProductRequestGetPayload<{
  select: typeof SUPPLIER_REQUEST_FIELDS;
}>;

export function toSupplierRequest(row: SupplierRequestRow) {
  return {
    ...row,
    availableActions:
      row.status === ProductRequestStatus.PENDING ? ['WITHDRAW'] : [],
  };
}

/**
 * A supplier's requests to supply products.
 *
 * Suppliers do not create offers. They describe what they can supply — with their own
 * code and the price and quantity they offer Propanet — and Propanet decides: adding
 * them to a product already in the catalogue, or creating a new one. Approval
 * (PlatformProductRequestsService) creates the supplier's offer, which then appears in
 * its products with these terms.
 *
 * Tenant scope throughout: RLS confines every read and write to the caller's own rows.
 */
@Injectable()
export class ProductRequestsService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListProductRequestsQueryDto) {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'sell');
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);

    const where: Prisma.ProductRequestWhereInput = {
      businessId: ctx.businessId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { sku: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    return this.tenantDb.withTenant(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.productRequest.count({ where, take: COUNT_CAP }),
        tx.productRequest.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: SUPPLIER_REQUEST_FIELDS,
        }),
      ]);
      return pageResult(rows.map(toSupplierRequest), { total, page, limit });
    });
  }

  async findOne(id: string) {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'sell');
    const row = await this.tenantDb.withTenant((tx) =>
      tx.productRequest.findFirst({
        where: { id, businessId: ctx.businessId },
        select: SUPPLIER_REQUEST_FIELDS,
      }),
    );
    if (!row) throw new NotFoundException('Request not found');
    return toSupplierRequest(row);
  }

  async create(dto: CreateProductRequestDto) {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'sell');
    const { businessId } = ctx;

    return this.tenantDb.withTenant(async (tx) => {
      // A code the supplier already uses would collide with its offer when the
      // request is approved. Refused now, while the supplier can still change it.
      const [offer, open] = await Promise.all([
        tx.product.findFirst({
          where: { businessId, sku: dto.sku },
          select: { id: true },
        }),
        tx.productRequest.findFirst({
          where: {
            businessId,
            sku: dto.sku,
            status: ProductRequestStatus.PENDING,
          },
          select: { id: true },
        }),
      ]);
      if (offer || open) {
        throw new ConflictException({
          message: offer
            ? 'You already supply a product with that code.'
            : 'You already have an open request with that code.',
          details: { field: 'sku' },
        });
      }

      const row = await tx.productRequest.create({
        data: {
          businessId,
          requestedBy: ctx.userId,
          name: dto.name,
          sku: dto.sku,
          category: dto.category,
          description: dto.description?.trim() || null,
          unit: dto.unit ?? 'unit',
          brand: dto.brand || null,
          packSize: dto.packSize || null,
          gtin: dto.gtin || null,
          price: dto.price,
          stock: dto.stock,
          minOrderQuantity: dto.minOrderQuantity ?? 1,
          leadTimeDays: dto.leadTimeDays ?? null,
          note: dto.note?.trim() || null,
        },
        select: SUPPLIER_REQUEST_FIELDS,
      });

      await this.audit.logTenantAction(tx, {
        action: 'product_request.create',
        resource: 'product_request',
        resourceId: row.id,
        after: { name: row.name, sku: row.sku, price: row.price },
      });
      return toSupplierRequest(row);
    });
  }

  /** Take back a request Propanet has not decided yet. */
  async withdraw(id: string) {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'sell');
    const { businessId } = ctx;

    return this.tenantDb.withTenant(async (tx) => {
      const { count } = await tx.productRequest.updateMany({
        where: { id, businessId, status: ProductRequestStatus.PENDING },
        data: { status: ProductRequestStatus.WITHDRAWN },
      });
      if (count !== 1) {
        const exists = await tx.productRequest.findFirst({
          where: { id, businessId },
          select: { id: true },
        });
        if (!exists) throw new NotFoundException('Request not found');
        throw new ConflictException(
          'Propanet has already decided on this request. Refresh to see the decision.',
        );
      }
      await this.audit.logTenantAction(tx, {
        action: 'product_request.withdraw',
        resource: 'product_request',
        resourceId: id,
      });
      const row = await tx.productRequest.findFirstOrThrow({
        where: { id, businessId },
        select: SUPPLIER_REQUEST_FIELDS,
      });
      return toSupplierRequest(row);
    });
  }
}
