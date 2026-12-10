import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, ProductStatus } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { PlatformDbService } from '../tenant/platform-db.service';
import { AuditService } from '../common/audit/audit.service';
import { AuthzService } from '../authz/authz.service';
import { isUniqueViolation } from '../common/prisma-errors';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { refreshAvailability } from '../sourcing/sourcing';
import { UpdateProductDto } from './dto/update-product.dto';
import { ListProductsQueryDto } from './dto/list-products.dto';
import { isListed } from './listing';

const PAGE_SIZES = { default: 20, max: 100 };

const PRODUCT_FIELDS = {
  id: true,
  name: true,
  sku: true,
  category: true,
  description: true,
  price: true,
  currency: true,
  stock: true,
  unit: true,
  minOrderQuantity: true,
  leadTimeDays: true,
  validUntil: true,
  images: true,
  status: true,
  listed: true,
  catalogProductId: true,
  blockedAt: true,
  blockedReason: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ProductSelect;

type ProductRow = Prisma.ProductGetPayload<{ select: typeof PRODUCT_FIELDS }>;

/**
 * The supplier's view of its own offer. `catalogProductId` is Propanet's sourcing
 * record: the supplier is told only whether Propanet sources the offer, not which of
 * Propanet's products it supplies.
 */
function toSupplierProduct(row: ProductRow) {
  const { catalogProductId, blockedAt, blockedReason, ...product } = row;
  return {
    ...product,
    sourced: catalogProductId !== null,
    // Propanet's block, and why: the supplier can read it but not lift it.
    blocked: blockedAt !== null,
    blockedReason: blockedAt !== null ? blockedReason : null,
  };
}

// A duplicate sku within the same business trips the [business_id, sku] unique
// constraint (P2002) — the only unique constraint a product write can hit. Translated
// to a 409, never a leaked 500.
const isSkuConflict = isUniqueViolation;

/**
 * A supplier's products — the catalogue products Propanet has assigned it, with the
 * terms it offers Propanet: its own code, its cost (`price` is the supplier's price to
 * Propanet), stock, minimum, lead time and validity.
 *
 * Suppliers do not create products here. They ask (product-requests), and Propanet
 * either adds them to a product already in its catalogue or creates a new one; the
 * offer row is created on approval. Nor do they delete one: a supplier stops selling
 * a product by archiving it, so purchase-order history keeps its offer. What the goods
 * are — name, category, unit, description, images — is the catalogue's.
 *
 * Buyers never read these rows: they shop Propanet's catalogue, whose products and
 * prices are Propanet's.
 *
 * Every operation runs through withTenant(), so RLS confines it to the caller's own
 * offers. When an offer that supplies a catalogue product changes (stock, offering,
 * validity), the catalogue's availability is recomputed as Propanet in the same
 * transaction (PlatformDbService.systemStep): the supplier cannot write Propanet's
 * catalogue, and the buyer must not see a stale "in stock".
 */
@Injectable()
export class ProductsService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly platformDb: PlatformDbService,
    private readonly audit: AuditService,
    private readonly authz: AuthzService,
  ) {}

  async list(query: ListProductsQueryDto) {
    const businessId = this.context.getRequired().businessId;
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);

    // Explicit tenant filter — defense in depth alongside RLS, so a misconfigured
    // BYPASSRLS connection would still scope this read to "my products".
    const where: Prisma.ProductWhereInput = {
      businessId,
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { sku: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.status ? { status: query.status } : {}),
    };

    return this.tenantDb.withTenant(async (tx) => {
      const [total, data] = await Promise.all([
        tx.product.count({ where, take: COUNT_CAP }),
        tx.product.findMany({
          where,
          skip,
          take: limit,
          // id breaks ties so rows created in the same millisecond cannot repeat or
          // vanish between pages.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: PRODUCT_FIELDS,
        }),
      ]);

      return pageResult(data.map(toSupplierProduct), { total, page, limit });
    });
  }

  async findOne(id: string) {
    const businessId = this.context.getRequired().businessId;
    // findFirst with an explicit business filter (not findUnique by id alone): the
    // tenant scope is part of the query, with RLS as the backstop.
    const product = await this.tenantDb.withTenant((tx) =>
      tx.product.findFirst({
        where: { id, businessId },
        select: PRODUCT_FIELDS,
      }),
    );
    if (!product) throw new NotFoundException('Product not found');
    return toSupplierProduct(product);
  }

  async update(id: string, dto: UpdateProductDto) {
    const businessId = this.context.getRequired().businessId;
    if (dto.validUntil && new Date(dto.validUntil).getTime() <= Date.now()) {
      throw new BadRequestException('validUntil must be in the future');
    }

    try {
      return await this.tenantDb.withTenant(async (tx) => {
        // Ownership is confirmed by the tenant-scoped read before we mutate by id.
        const before = await tx.product.findFirst({
          where: { id, businessId },
          select: PRODUCT_FIELDS,
        });
        if (!before) throw new NotFoundException('Product not found');

        // `status` is the offering intent. Changing it is product.publish's job —
        // without this check any role with product.update (Warehouse, say) could
        // offer a product by editing it, which is the split the two permissions make.
        if (dto.status !== undefined && dto.status !== before.status) {
          await this.authz.assert('product.publish');
        }

        const business = await this.loadOwningBusiness(tx, businessId);
        const status = dto.status ?? before.status;
        const validUntil =
          dto.validUntil === undefined
            ? before.validUntil
            : dto.validUntil === null
              ? null
              : new Date(dto.validUntil);

        const { validUntil: _ignored, ...fields } = dto;
        const product = await tx.product.update({
          where: { id },
          data: {
            ...fields,
            validUntil,
            // Recomputed, never taken from the client: `listed` is what Propanet's
            // sourcing trusts.
            listed: isListed({
              blocked: before.blockedAt !== null,
              status,
              businessStatus: business.status,
              businessCanSell: business.canSell,
              validUntil,
            }),
          },
          select: PRODUCT_FIELDS,
        });

        await this.audit.logTenantAction(tx, {
          action: 'product.update',
          resource: 'product',
          resourceId: id,
          before: auditShape(before),
          after: auditShape(product),
        });

        await this.refreshCatalogue(tx, [
          before.catalogProductId,
          product.catalogProductId,
        ]);
        return toSupplierProduct(product);
      });
    } catch (error) {
      if (isSkuConflict(error)) {
        throw new ConflictException('A product with that SKU already exists');
      }
      throw error;
    }
  }

  /**
   * Offer a product to Propanet, or withdraw the offer. Split out from `update`
   * because it is the one product change that commits the business to sell — so it
   * gets its own permission and its own audit action.
   */
  async setPublished(id: string, published: boolean) {
    const businessId = this.context.getRequired().businessId;

    return this.tenantDb.withTenant(async (tx) => {
      const before = await tx.product.findFirst({
        where: { id, businessId },
        select: PRODUCT_FIELDS,
      });
      if (!before) throw new NotFoundException('Product not found');

      const business = await this.loadOwningBusiness(tx, businessId);
      if (published && !business.canSell) {
        throw new BadRequestException(
          'This business is not set up to sell, so its products cannot be offered.',
        );
      }

      const status = published ? ProductStatus.PUBLISHED : ProductStatus.DRAFT;
      const product = await tx.product.update({
        where: { id },
        data: {
          status,
          listed: isListed({
            blocked: before.blockedAt !== null,
            status,
            businessStatus: business.status,
            businessCanSell: business.canSell,
            validUntil: before.validUntil,
          }),
        },
        select: PRODUCT_FIELDS,
      });

      await this.audit.logTenantAction(tx, {
        action: published ? 'product.publish' : 'product.unpublish',
        resource: 'product',
        resourceId: id,
        before: { status: before.status, listed: before.listed },
        after: { status: product.status, listed: product.listed },
      });

      await this.refreshCatalogue(tx, [product.catalogProductId]);
      return toSupplierProduct(product);
    });
  }

  /**
   * Recompute the availability of the catalogue products this offer supplies, as
   * Propanet, inside the supplier's transaction. A no-op for an offer Propanet does
   * not source (the common case), so nothing extra runs.
   */
  private async refreshCatalogue(
    tx: Prisma.TransactionClient,
    catalogProductIds: (string | null)[],
  ): Promise<void> {
    if (!catalogProductIds.some(Boolean)) return;
    await this.platformDb.systemStep(tx, () =>
      refreshAvailability(tx, catalogProductIds),
    );
  }

  /**
   * The owning business's capability + status, needed to recompute `listed`.
   * Reads inside the tenant transaction, so the businesses RLS policy confirms it is
   * the caller's own business.
   */
  private async loadOwningBusiness(
    tx: Prisma.TransactionClient,
    businessId: string,
  ) {
    const business = await tx.business.findFirst({
      where: { id: businessId },
      select: { status: true, canSell: true },
    });
    if (!business) {
      // The tenant token named a business the tenant transaction cannot see — a
      // broken context, not a user error.
      throw new NotFoundException('Business not found');
    }
    return business;
  }
}

/** What the supplier's own audit feed records about an offer. */
function auditShape(row: ProductRow) {
  const { catalogProductId: _sourcing, ...product } = row;
  return {
    ...product,
    validUntil: product.validUntil?.toISOString() ?? null,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
  };
}
