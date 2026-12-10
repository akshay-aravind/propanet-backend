import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  AllocationStatus,
  BusinessStatus,
  OrderStatus,
  Prisma,
  ProductStatus,
  PurchaseOrderStatus,
} from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { countsByParent, referenceSearch } from '../common/list-helpers';
import { isListed } from '../products/listing';
import { refreshAvailabilityForBusiness } from '../sourcing/sourcing';
import { ORDER_FIELDS } from '../orders/orders.serializer';
import { round2 } from '../common/money';
import { ListBusinessesQueryDto } from './dto/list-businesses.dto';
import { UpdateBusinessStandingDto } from './dto/update-business-standing.dto';
import { UpdateCatalogCategoriesDto } from './dto/update-catalog-categories.dto';
import { normalizeCategories } from '../catalog/buyer-scope';
import { ListPlatformOrdersQueryDto } from './dto/list-platform-orders.dto';
import {
  ListPlatformProductsQueryDto,
  OfferState,
} from './dto/list-platform-products.dto';

const PAGE_SIZES = { default: 25, max: 100 };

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
  postalCode: true,
  country: true,
  canBuy: true,
  canSell: true,
  status: true,
  catalogCategories: true,
  createdAt: true,
} satisfies Prisma.BusinessSelect;

/** A purchase order that is still owed, or has been, fulfilled. */
const ACTIVE_PO: Prisma.PurchaseOrderWhereInput = {
  status: {
    notIn: [PurchaseOrderStatus.DECLINED, PurchaseOrderStatus.CANCELLED],
  },
};

/**
 * Propanet's own view of the platform: every business, every supplier offer, every
 * order.
 *
 * Runs on the platform plane throughout. Reads are cross-tenant by policy; writes
 * are confined to the things Propanet genuinely owns — a business's standing and
 * capability, and the `listed` flag that follows from it. Routing and fulfilment are
 * PlatformFulfilmentService's; anything a staff member needs to do inside a tenant
 * goes through SupportAccessService, where it is time-boxed and attributed.
 */
@Injectable()
export class PlatformOversightService {
  private readonly logger = new Logger(PlatformOversightService.name);

  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
  ) {}

  // ── Businesses ─────────────────────────────────────────────────────────────

  async listBusinesses(query: ListBusinessesQueryDto) {
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);

    const where: Prisma.BusinessWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.capability === 'buyer' ? { canBuy: true } : {}),
      ...(query.capability === 'seller' ? { canSell: true } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { slug: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, data] = await Promise.all([
        tx.business.count({ where, take: COUNT_CAP }),
        tx.business.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: BUSINESS_FIELDS,
        }),
      ]);
      // Counted for this page only (see countsByParent): products and orders are
      // the platform's largest tables.
      const ids = data.map((business) => business.id);
      const [products, members, orders] = await Promise.all([
        tx.product.groupBy({
          by: ['businessId'],
          where: { businessId: { in: ids } },
          _count: { _all: true },
        }),
        tx.membership.groupBy({
          by: ['businessId'],
          where: { businessId: { in: ids } },
          _count: { _all: true },
        }),
        tx.order.groupBy({
          by: ['buyerBusinessId'],
          where: { buyerBusinessId: { in: ids } },
          _count: { _all: true },
        }),
      ]);
      const productCount = countsByParent(products, 'businessId');
      const memberCount = countsByParent(members, 'businessId');
      const orderCount = countsByParent(orders, 'buyerBusinessId');

      return pageResult(
        data.map((business) => ({
          ...business,
          productCount: productCount(business.id),
          memberCount: memberCount(business.id),
          orderCount: orderCount(business.id),
        })),
        { total, page, limit },
      );
    });
  }

  async getBusiness(id: string) {
    return this.platformDb.withPlatform(async (tx) => {
      const business = await tx.business.findUnique({
        where: { id },
        select: {
          ...BUSINESS_FIELDS,
          memberships: {
            select: {
              id: true,
              status: true,
              createdAt: true,
              user: { select: { email: true } },
              roles: { select: { role: { select: { name: true } } } },
            },
          },
        },
      });
      if (!business) throw new NotFoundException('Business not found');

      const [productCount, orderCount, purchaseOrderCount] = await Promise.all([
        tx.product.count({ where: { businessId: id } }),
        tx.order.count({ where: { buyerBusinessId: id } }),
        tx.purchaseOrder.count({ where: { businessId: id } }),
      ]);
      return { ...business, productCount, orderCount, purchaseOrderCount };
    });
  }

  /**
   * Change a business's standing or capability — suspending it, or granting it the
   * right to buy or sell.
   *
   * This is the second place the offer listing invariant lives (the first is
   * ProductsService); both go through `isListed` so the rule has one definition.
   * Suspending a supplier takes its offers out of Propanet's sourcing — and the
   * catalogue's availability follows, in the same transaction — while reinstating it
   * restores exactly what it had offered, because the supplier's own `status` is
   * never overwritten here.
   */
  async updateBusinessStanding(id: string, dto: UpdateBusinessStandingDto) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const before = await tx.business.findUnique({
        where: { id },
        select: BUSINESS_FIELDS,
      });
      if (!before) throw new NotFoundException('Business not found');

      const business = await tx.business.update({
        where: { id },
        data: {
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          ...(dto.canBuy !== undefined ? { canBuy: dto.canBuy } : {}),
          ...(dto.canSell !== undefined ? { canSell: dto.canSell } : {}),
        },
        select: BUSINESS_FIELDS,
      });

      const relisted = await this.recomputeListings(tx, business);
      await refreshAvailabilityForBusiness(tx, business.id);

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: id,
        onBehalfOf: id,
        action: 'business.standing_update',
        resource: 'business',
        resourceId: id,
        before: {
          status: before.status,
          canBuy: before.canBuy,
          canSell: before.canSell,
        },
        after: {
          status: business.status,
          canBuy: business.canBuy,
          canSell: business.canSell,
          reason: dto.reason,
        },
      });

      this.logger.log(
        `Business ${business.id} standing changed by ${employeeId}; ` +
          `${relisted} offer(s) recomputed`,
      );

      return business;
    });
  }

  /**
   * Set the catalogue categories a business may buy from; an empty list is the whole
   * catalogue. Takes effect on the buyer's next request: every buyer read of the
   * catalogue applies it (src/catalog/buyer-scope.ts), so products outside the set
   * drop out of the storefront and the basket shows them as unavailable.
   *
   * A name need not exist in the catalogue yet — staff may set a buyer up before its
   * products are listed — but it is matched exactly, so the console offers the
   * catalogue's own category names.
   */
  async updateCatalogCategories(id: string, dto: UpdateCatalogCategoriesDto) {
    const { employeeId } = this.context.getRequired();
    const categories = normalizeCategories(dto.categories);

    return this.platformDb.withPlatform(async (tx) => {
      const before = await tx.business.findUnique({
        where: { id },
        select: { catalogCategories: true },
      });
      if (!before) throw new NotFoundException('Business not found');

      const business = await tx.business.update({
        where: { id },
        data: { catalogCategories: categories },
        select: BUSINESS_FIELDS,
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: id,
        onBehalfOf: id,
        action: 'business.catalog_categories_update',
        resource: 'business',
        resourceId: id,
        before: { catalogCategories: before.catalogCategories },
        after: { catalogCategories: categories, reason: dto.reason },
      });

      return business;
    });
  }

  /**
   * Recompute `listed` for every offer of a business whose standing changed. Three
   * bulk updates rather than a row-by-row loop: the answer is the same for every
   * offer in the same state, whether the supplier has ten or ten thousand.
   */
  private async recomputeListings(
    tx: Prisma.TransactionClient,
    business: { id: string; status: BusinessStatus; canSell: boolean },
  ): Promise<number> {
    const now = new Date();
    const offeredShouldList = isListed({
      status: ProductStatus.PUBLISHED,
      businessStatus: business.status,
      businessCanSell: business.canSell,
      now,
    });

    const current = await tx.product.updateMany({
      where: {
        businessId: business.id,
        status: ProductStatus.PUBLISHED,
        blockedAt: null,
        OR: [{ validUntil: null }, { validUntil: { gt: now } }],
      },
      data: { listed: offeredShouldList },
    });
    // A lapsed offer stays out whatever the standing; so does anything the supplier
    // has not offered — stated rather than assumed.
    const out = await tx.product.updateMany({
      where: {
        businessId: business.id,
        OR: [
          { status: { not: ProductStatus.PUBLISHED } },
          { validUntil: { lte: now } },
          { blockedAt: { not: null } },
        ],
      },
      data: { listed: false },
    });

    return current.count + out.count;
  }

  // ── Supplier offers ────────────────────────────────────────────────────────

  /**
   * Every supplier offer on the platform, WITH its supplier and whether Propanet
   * sources it. `sourced=false` is the sourcing queue: offered, not yet in the
   * catalogue. Reachable only with a platform token.
   */
  async listProducts(query: ListPlatformProductsQueryDto) {
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);

    const where: Prisma.ProductWhereInput = {
      ...(query.businessId ? { businessId: query.businessId } : {}),
      ...(query.listedOnly ? { listed: true } : {}),
      ...(query.sourced === true ? { catalogProductId: { not: null } } : {}),
      ...(query.sourced === false ? { catalogProductId: null } : {}),
      ...(query.catalogProductId
        ? { catalogProductId: query.catalogProductId }
        : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { sku: { contains: query.search, mode: 'insensitive' } },
              {
                catalogProduct: {
                  sku: { startsWith: query.search.trim().toUpperCase() },
                },
              },
            ],
          }
        : {}),
      ...(query.category
        ? {
            OR: [
              { catalogProduct: { category: query.category } },
              { catalogProductId: null, category: query.category },
            ],
          }
        : {}),
      ...offerStateWhere(query.state),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, data] = await Promise.all([
        tx.product.count({ where, take: COUNT_CAP }),
        tx.product.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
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
            blockedAt: true,
            blockedReason: true,
            createdAt: true,
            updatedAt: true,
            business: { select: { id: true, name: true, slug: true } },
            catalogProduct: {
              select: {
                id: true,
                sku: true,
                name: true,
                price: true,
                category: true,
                unit: true,
                images: true,
                brand: true,
                packSize: true,
                status: true,
              },
            },
            sellPrice: { select: { price: true } },
          },
        }),
      ]);

      return pageResult(
        data.map(({ sellPrice, ...offer }) => ({
          ...offer,
          // What Propanet sells this offer's units at (stored per offer).
          sellPrice: sellPrice?.price ?? null,
          state: offerState(offer),
        })),
        { total, page, limit },
      );
    });
  }

  // ── Orders ─────────────────────────────────────────────────────────────────

  /**
   * Every order, with its buyer and — from its live purchase orders — its suppliers
   * (an order split across suppliers has one purchase order each) and what they cost.
   * The routing queue is `unassignedOnly`: placed orders still being sourced. Each
   * row says whether shares are waiting to be verified with a supplier, and whether a
   * price change is waiting for the buyer.
   */
  async listOrders(query: ListPlatformOrdersQueryDto) {
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);

    const where: Prisma.OrderWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.buyerBusinessId
        ? { buyerBusinessId: query.buyerBusinessId }
        : {}),
      ...(query.supplierBusinessId
        ? {
            purchaseOrders: {
              some: { ...ACTIVE_PO, businessId: query.supplierBusinessId },
            },
          }
        : {}),
      ...(query.search
        ? referenceSearch(query.search, 'ORD', 'reference')
        : {}),
      ...(query.unassignedOnly ? { status: OrderStatus.SUBMITTED } : {}),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, data] = await Promise.all([
        tx.order.count({ where, take: COUNT_CAP }),
        tx.order.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            ...ORDER_FIELDS,
            buyerBusiness: { select: { id: true, name: true } },
            purchaseOrders: {
              where: ACTIVE_PO,
              orderBy: { createdAt: 'asc' },
              select: {
                id: true,
                reference: true,
                status: true,
                subtotal: true,
                business: { select: { id: true, name: true } },
              },
            },
          },
        }),
      ]);
      const ids = data.map((order) => order.id);
      // Counted for this page only (see countsByParent).
      const [lines, unrouted] = await Promise.all([
        tx.orderLine.groupBy({
          by: ['orderId'],
          where: { orderId: { in: ids } },
          _count: { _all: true },
        }),
        // Shares not on any purchase order: units staff still need to send.
        tx.orderLineAllocation.groupBy({
          by: ['orderId'],
          where: {
            orderId: { in: ids },
            status: { not: AllocationStatus.SUPERSEDED },
            OR: [
              { purchaseOrderLineId: null },
              {
                purchaseOrderLine: {
                  purchaseOrder: {
                    status: {
                      in: [
                        PurchaseOrderStatus.DECLINED,
                        PurchaseOrderStatus.CANCELLED,
                      ],
                    },
                  },
                },
              },
            ],
          },
          _count: { _all: true },
        }),
      ]);
      const lineCount = countsByParent(lines, 'orderId');
      const unroutedCount = countsByParent(unrouted, 'orderId');

      return pageResult(
        data.map(({ purchaseOrders, ...order }) => ({
          ...order,
          lineCount: lineCount(order.id),
          purchaseOrders: purchaseOrders.map((po) => ({
            id: po.id,
            reference: po.reference,
            status: po.status,
            cost: po.subtotal,
          })),
          // What the live purchase orders cost Propanet, before tax.
          cost:
            purchaseOrders.length > 0
              ? round2(purchaseOrders.reduce((sum, po) => sum + po.subtotal, 0))
              : null,
          suppliers: [
            ...new Map(
              purchaseOrders.map((po) => [po.business.id, po.business]),
            ).values(),
          ],
          unroutedShares: unroutedCount(order.id),
        })),
        { total, page, limit },
      );
    });
  }
}

/** The filter for one offer state (see ListPlatformProductsQueryDto.state). */
function offerStateWhere(state?: OfferState): Prisma.ProductWhereInput {
  switch (state) {
    case 'selling':
      return { listed: true };
    case 'blocked':
      return { blockedAt: { not: null } };
    case 'paused':
      return {
        blockedAt: null,
        listed: false,
        catalogProductId: { not: null },
        status: { not: ProductStatus.ARCHIVED },
      };
    case 'unassigned':
      return {
        blockedAt: null,
        catalogProductId: null,
        status: { not: ProductStatus.ARCHIVED },
      };
    case 'archived':
      return { blockedAt: null, status: ProductStatus.ARCHIVED };
    default:
      return {};
  }
}

/** The state an offer is in, by the same rules as offerStateWhere. */
function offerState(offer: {
  listed: boolean;
  blockedAt: Date | null;
  catalogProductId?: string | null;
  catalogProduct: { id: string } | null;
  status: ProductStatus;
}): OfferState {
  if (offer.blockedAt) return 'blocked';
  if (offer.status === ProductStatus.ARCHIVED) return 'archived';
  if (offer.listed) return 'selling';
  if (!offer.catalogProduct) return 'unassigned';
  return 'paused';
}
