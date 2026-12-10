import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  BusinessStatus,
  CatalogProductStatus,
  Prisma,
  ProductRequestStatus,
  ProductStatus,
} from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { countsByParent } from '../common/list-helpers';
import { isUniqueViolation } from '../common/prisma-errors';
import { isListed } from '../products/listing';
import { CatalogAdminService } from '../sourcing/catalog-admin.service';
import {
  ApproveProductRequestDto,
  ListProductRequestsQueryDto,
  RejectProductRequestDto,
} from './dto/product-request.dto';

const PAGE_SIZES = { default: 25, max: 100 };

/** How many catalogue products to suggest as matches for a request. */
const MAX_MATCHES = 8;

const REQUEST_FIELDS = {
  id: true,
  businessId: true,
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
  catalogProductId: true,
  decisionNote: true,
  decidedBy: true,
  decidedAt: true,
  createdAt: true,
  updatedAt: true,
  business: { select: { id: true, name: true, status: true, canSell: true } },
  catalogProduct: {
    select: {
      id: true,
      sku: true,
      name: true,
      category: true,
      status: true,
      images: true,
    },
  },
} satisfies Prisma.ProductRequestSelect;

type RequestRow = Prisma.ProductRequestGetPayload<{
  select: typeof REQUEST_FIELDS;
}>;

/**
 * Propanet's queue of supplier product requests, and the decision on each.
 *
 * Approving is how a supplier comes to sell a product. In one transaction:
 *
 *   existing catalogue product ── create the supplier's offer for it ── map it (priced
 *                                                                        by the product's
 *                                                                        own method)
 *   new catalogue product ──────── create the offer ── create the product from it
 *                                                       (the offer's cost is the basis)
 *
 * A request carried over from an offer made before this flow already has its offer:
 * approving maps that offer instead of creating another.
 *
 * The offer is the supplier's from then on (its price, stock and availability), under
 * its own RLS; its name, category and unit are the catalogue product's, so the
 * purchase orders it receives use Propanet's wording for the goods.
 */
@Injectable()
export class PlatformProductRequestsService {
  private readonly logger = new Logger(PlatformProductRequestsService.name);

  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
    private readonly catalog: CatalogAdminService,
  ) {}

  async list(query: ListProductRequestsQueryDto) {
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);
    const where: Prisma.ProductRequestWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { sku: { contains: query.search, mode: 'insensitive' } },
              {
                business: {
                  name: { contains: query.search, mode: 'insensitive' },
                },
              },
            ],
          }
        : {}),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, rows, pending] = await Promise.all([
        tx.productRequest.count({ where, take: COUNT_CAP }),
        tx.productRequest.findMany({
          where,
          skip,
          take: limit,
          // The queue reads oldest first while it is pending; history newest first.
          orderBy:
            query.status === ProductRequestStatus.PENDING
              ? [{ createdAt: 'asc' }, { id: 'asc' }]
              : [{ createdAt: 'desc' }, { id: 'desc' }],
          select: REQUEST_FIELDS,
        }),
        tx.productRequest.count({
          where: { status: ProductRequestStatus.PENDING },
          take: COUNT_CAP,
        }),
      ]);
      return {
        ...pageResult(rows.map(toStaffRequest), { total, page, limit }),
        pendingCount: pending,
      };
    });
  }

  /** One request, with the catalogue products it may be. */
  async detail(id: string) {
    return this.platformDb.withPlatform((tx) => this.read(tx, id));
  }

  async approve(id: string, dto: ApproveProductRequestDto) {
    const { employeeId } = this.context.getRequired();
    if (Boolean(dto.catalogProductId) === Boolean(dto.product)) {
      throw new BadRequestException(
        'Choose a catalogue product for this supplier, or describe a new one — not both.',
      );
    }

    try {
      return await this.platformDb.withPlatform(async (tx) => {
        const request = await this.claimPending(tx, id);
        const supplier = request.business;
        if (!supplier.canSell || supplier.status !== BusinessStatus.ACTIVE) {
          throw new ConflictException(
            'This business cannot sell right now. Reinstate it, or allow it to sell, before approving.',
          );
        }

        const target = dto.catalogProductId
          ? await tx.catalogProduct.findUnique({
              where: { id: dto.catalogProductId },
              select: { id: true, name: true, category: true, unit: true },
            })
          : null;
        if (dto.catalogProductId && !target) {
          throw new NotFoundException('Catalogue product not found');
        }
        if (target) {
          const supplies = await tx.product.findFirst({
            where: {
              businessId: supplier.id,
              catalogProductId: target.id,
              ...(request.offerId ? { id: { not: request.offerId } } : {}),
            },
            select: { id: true },
          });
          if (supplies) {
            throw new ConflictException(
              'This supplier already supplies that product. Reject the request, or choose another product.',
            );
          }
        }

        // The catalogue's wording for the goods: an existing product's, or the new
        // one staff are creating.
        const goods = target ?? {
          name: dto.product!.name,
          category: dto.product!.category,
          unit: dto.product!.unit ?? request.unit,
        };
        const offerId =
          request.offerId ?? (await this.createOffer(tx, request, goods)).id;

        let catalogProductId: string;
        if (target) {
          await this.catalog.mapOfferIn(tx, target.id, offerId);
          catalogProductId = target.id;
        } else {
          const created = await this.catalog.createIn(tx, {
            ...dto.product!,
            unit: goods.unit,
            offerId,
            status: dto.product!.status ?? CatalogProductStatus.DRAFT,
          });
          catalogProductId = created.id;
        }

        await tx.productRequest.update({
          where: { id },
          data: {
            status: ProductRequestStatus.APPROVED,
            offerId,
            catalogProductId,
            decisionNote: dto.note?.trim() || null,
            decidedBy: employeeId,
            decidedAt: new Date(),
          },
        });

        // In the supplier's own feed: that it was approved, and its offer. Which
        // catalogue product it supplies is Propanet's, so it is not in this entry.
        await this.audit.record(tx, {
          actorType: 'employee',
          actorId: employeeId,
          businessId: supplier.id,
          action: 'product_request.approve',
          resource: 'product_request',
          resourceId: id,
          after: { offerId, note: dto.note?.trim() || null },
        });
        await this.audit.record(tx, {
          actorType: 'employee',
          actorId: employeeId,
          businessId: null,
          action: 'catalog.supplier_added',
          resource: 'catalog_product',
          resourceId: catalogProductId,
          after: {
            productRequestId: id,
            supplierBusinessId: supplier.id,
            offerId,
            created: !target,
          },
        });

        this.logger.log(
          `Product request ${id} approved by ${employeeId}: offer ${offerId} → ${catalogProductId}`,
        );
        return this.read(tx, id);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          'The supplier already uses this code for another product. Ask it to raise the request with a different code.',
        );
      }
      throw error;
    }
  }

  async reject(id: string, dto: RejectProductRequestDto) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const request = await this.claimPending(tx, id);
      await tx.productRequest.update({
        where: { id },
        data: {
          status: ProductRequestStatus.REJECTED,
          decisionNote: dto.reason,
          decidedBy: employeeId,
          decidedAt: new Date(),
        },
      });
      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: request.businessId,
        action: 'product_request.reject',
        resource: 'product_request',
        resourceId: id,
        after: { reason: dto.reason },
      });
      return this.read(tx, id);
    });
  }

  // ── internals ────────────────────────────────────────────────────────────

  /**
   * Lock a request and confirm it is still waiting for a decision. Two staff members
   * deciding at once: the second waits on the lock, then finds it decided.
   */
  private async claimPending(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<RequestRow> {
    await tx.$queryRaw`SELECT id FROM "product_requests" WHERE id = ${id} FOR UPDATE`;
    const request = await tx.productRequest.findUnique({
      where: { id },
      select: REQUEST_FIELDS,
    });
    if (!request) throw new NotFoundException('Request not found');
    if (request.status !== ProductRequestStatus.PENDING) {
      throw new ConflictException(
        'This request has already been decided or withdrawn. Refresh to see it.',
      );
    }
    return request;
  }

  /**
   * The supplier's offer for an approved request: its own code and terms, the
   * catalogue's wording for the goods. Offered straight away — the supplier asked to
   * sell it — and listed if the supplier may sell.
   */
  private async createOffer(
    tx: Prisma.TransactionClient,
    request: RequestRow,
    goods: { name: string; category: string; unit: string },
  ) {
    return tx.product.create({
      data: {
        businessId: request.businessId,
        name: goods.name,
        sku: request.sku,
        category: goods.category,
        description: request.description,
        price: request.price,
        stock: request.stock,
        unit: goods.unit,
        minOrderQuantity: request.minOrderQuantity,
        leadTimeDays: request.leadTimeDays,
        images: [],
        status: ProductStatus.PUBLISHED,
        listed: isListed({
          status: ProductStatus.PUBLISHED,
          businessStatus: request.business.status,
          businessCanSell: request.business.canSell,
        }),
      },
      select: { id: true },
    });
  }

  private async read(tx: Prisma.TransactionClient, id: string) {
    const row = await tx.productRequest.findUnique({
      where: { id },
      select: REQUEST_FIELDS,
    });
    if (!row) throw new NotFoundException('Request not found');

    const staffIds = [row.decidedBy].filter((v): v is string => Boolean(v));
    const [decider, matches] = await Promise.all([
      staffIds.length
        ? tx.employee.findFirst({
            where: { id: staffIds[0] },
            select: { email: true },
          })
        : null,
      row.status === ProductRequestStatus.PENDING
        ? this.matches(tx, row)
        : Promise.resolve([]),
    ]);
    return {
      ...toStaffRequest(row),
      decidedBy: decider?.email ?? row.decidedBy,
      matches,
    };
  }

  /**
   * Catalogue products this request may be, best first:
   *
   *   1. the same barcode — the same goods, as far as a barcode can say;
   *   2. the same brand, with a name sharing words with it;
   *   3. names sharing words with it, then the rest of its category.
   *
   * A suggestion for staff, never a decision: pack size and specification decide
   * whether it is really the same product. Each match says why it was suggested.
   */
  private async matches(tx: Prisma.TransactionClient, request: RequestRow) {
    const words = [
      ...new Set(
        request.name
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter((word) => word.length >= 3),
      ),
    ].slice(0, 4);
    const brand = request.brand?.trim().toLowerCase() || null;
    const products = await tx.catalogProduct.findMany({
      where: {
        status: { not: CatalogProductStatus.ARCHIVED },
        OR: [
          ...(request.gtin ? [{ gtin: request.gtin }] : []),
          ...(brand
            ? [{ brand: { equals: brand, mode: 'insensitive' as const } }]
            : []),
          ...words.map((word) => ({
            name: { contains: word, mode: 'insensitive' as const },
          })),
          { category: request.category },
        ],
      },
      take: 60,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        sku: true,
        name: true,
        category: true,
        unit: true,
        status: true,
        price: true,
        stock: true,
        images: true,
        brand: true,
        packSize: true,
        gtin: true,
      },
    });

    type Reason = 'BARCODE' | 'BRAND' | 'NAME' | 'CATEGORY';
    const ranked = products
      .map((product) => {
        const nameHits = words.filter((word) =>
          product.name.toLowerCase().includes(word),
        ).length;
        const sameBarcode =
          Boolean(request.gtin) && product.gtin === request.gtin;
        const sameBrand =
          Boolean(brand) && product.brand?.trim().toLowerCase() === brand;
        const reason: Reason = sameBarcode
          ? 'BARCODE'
          : sameBrand && nameHits > 0
            ? 'BRAND'
            : nameHits > 0
              ? 'NAME'
              : 'CATEGORY';
        const score =
          (sameBarcode ? 1000 : 0) +
          (sameBrand ? 100 : 0) +
          nameHits * 10 +
          (product.category === request.category ? 1 : 0) +
          (request.packSize &&
          product.packSize?.trim().toLowerCase() ===
            request.packSize.trim().toLowerCase()
            ? 5
            : 0);
        return { product, reason, score };
      })
      .sort((x, y) => y.score - x.score)
      .slice(0, MAX_MATCHES);

    const ids = ranked.map((entry) => entry.product.id);
    const [offers, own] = await Promise.all([
      tx.product.groupBy({
        by: ['catalogProductId'],
        where: { catalogProductId: { in: ids }, listed: true },
        _count: { _all: true },
      }),
      tx.product.findMany({
        where: {
          catalogProductId: { in: ids },
          businessId: request.businessId,
        },
        select: { catalogProductId: true },
      }),
    ]);
    const supplierCount = countsByParent(offers, 'catalogProductId');
    const supplied = new Set(own.map((offer) => offer.catalogProductId));
    return ranked.map(({ product, reason }) => ({
      ...product,
      matchedBy: reason,
      supplierCount: supplierCount(product.id),
      alreadySupplied: supplied.has(product.id),
    }));
  }
}

function toStaffRequest(row: RequestRow) {
  const { business, catalogProduct, businessId: _id, ...request } = row;
  return {
    ...request,
    supplier: { id: business.id, name: business.name },
    catalogProduct,
    legacyOffer:
      Boolean(row.offerId) && row.status === ProductRequestStatus.PENDING,
  };
}
