import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantDbService } from '../tenant/tenant-db.service';
import { TenantContextService } from '../tenant/tenant-context.service';
import { PlatformDbService } from '../tenant/platform-db.service';
import { requireCapability } from '../tenant/capabilities';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { BrowseCatalogQueryDto } from './dto/browse-catalog.dto';
import { buyerQuantityPrices, buyerUnitPrices } from './buyer-pricing';
import { toBuyerPriceView } from '../sourcing/quantity-pricing';
import { buyerCatalogScope } from './buyer-scope';

const PAGE_SIZES = { default: 24, max: 60 };

/**
 * The buyer-facing view of a Propanet product. This shape is the anonymity boundary
 * for the catalogue.
 *
 * Every field is Propanet's own: its code (never a supplier SKU), its name and
 * description, its images, its selling price. The row it reads is a catalog_products
 * row, which has no supplier column at all — and the supplier offers behind it live
 * in a table a buyer's context cannot read. `stock` is the combined availability of
 * every offer supplying the product, never one supplier's figure.
 *
 * Anything added here is added for every buyer on the platform. Before adding a
 * field, ask whether two buyers comparing notes could use it to fingerprint a
 * supplier.
 */
export const CATALOG_FIELDS = {
  id: true,
  sku: true,
  name: true,
  category: true,
  description: true,
  price: true,
  stock: true,
  unit: true,
  images: true,
  // The product template: Propanet's own description of the goods.
  brand: true,
  packSize: true,
  specifications: true,
} satisfies Prisma.CatalogProductSelect;

/** Availability is derived, not stored — one rule, shared with the buyer UI. */
const LOW_STOCK_THRESHOLD = 100;

export type Availability = 'In Stock' | 'Low Stock' | 'Out of Stock';

export function deriveAvailability(stock: number): Availability {
  if (stock <= 0) return 'Out of Stock';
  if (stock < LOW_STOCK_THRESHOLD) return 'Low Stock';
  return 'In Stock';
}

type CatalogRow = Prisma.CatalogProductGetPayload<{
  select: typeof CATALOG_FIELDS;
}>;

export function toCatalogItem(product: CatalogRow) {
  return { ...product, availability: deriveAvailability(product.stock) };
}

/**
 * Propanet's catalogue, as a buyer sees it.
 *
 * Reads run through withTenant() like any other tenant query; the `customer_read` RLS
 * policy on catalog_products admits listed rows to any business context. The service
 * adds the capability check RLS cannot express: a business Propanet has not set up to
 * buy does not shop the catalogue — for a supplier it would mean reading Propanet's
 * selling price for the products it supplies.
 */
@Injectable()
export class CatalogService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly context: TenantContextService,
    private readonly platformDb: PlatformDbService,
  ) {}

  private requireBuyer(): void {
    requireCapability(this.context.getRequired(), 'buy');
  }

  /**
   * What this buyer may see: listed (stated as well as enforced by RLS) and within
   * the business's catalogue categories, if Propanet has set any. The base filter
   * for every read here.
   */
  private scope(
    tx: Prisma.TransactionClient,
  ): Promise<Prisma.CatalogProductWhereInput> {
    return buyerCatalogScope(tx, this.context.getRequired().businessId);
  }

  async browse(query: BrowseCatalogQueryDto) {
    this.requireBuyer();
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);

    return this.tenantDb.withTenant(async (tx) => {
      // AND, not a spread: the scope may already filter category (to the buyer's
      // set), and a chosen category must narrow that, not replace it.
      const where: Prisma.CatalogProductWhereInput = {
        AND: [
          await this.scope(tx),
          {
            ...(query.category ? { category: query.category } : {}),
            ...(query.search
              ? { name: { contains: query.search, mode: 'insensitive' } }
              : {}),
            ...(query.inStockOnly ? { stock: { gt: 0 } } : {}),
            ...(priceFilter(query) ?? {}),
          },
        ],
      };

      const [total, rows] = await Promise.all([
        tx.catalogProduct.count({ where, take: COUNT_CAP }),
        tx.catalogProduct.findMany({
          where,
          skip,
          take: limit,
          // id breaks ties (equal prices, equal names) so pages never overlap.
          orderBy: [ORDER_BY[query.sort ?? 'relevance'], { id: 'asc' }],
          select: CATALOG_FIELDS,
        }),
      ]);

      return pageResult(rows.map(toCatalogItem), { total, page, limit });
    });
  }

  /**
   * One product. An unlisted or unknown id resolves to 404, and so does one outside
   * the buyer's categories.
   */
  async findOne(id: string) {
    this.requireBuyer();
    const product = await this.tenantDb.withTenant(async (tx) =>
      tx.catalogProduct.findFirst({
        where: { id, ...(await this.scope(tx)) },
        select: CATALOG_FIELDS,
      }),
    );
    if (!product) throw new NotFoundException('Product not found');
    return toCatalogItem(product);
  }

  /**
   * What `quantity` units of one product would cost this buyer now: one blended price
   * per unit (and whether it is above the listed price because stock at that price is
   * limited), and any units that cannot be supplied. Re-priced at checkout from the same rules, so this is what the buyer
   * would be charged if nothing moves in between.
   */
  async priceFor(id: string, quantity: number) {
    this.requireBuyer();
    const { businessId } = this.context.getRequired();

    return this.tenantDb.withTenant(async (tx) => {
      const product = await tx.catalogProduct.findFirst({
        where: { id, ...(await this.scope(tx)) },
        select: { id: true, price: true },
      });
      if (!product) throw new NotFoundException('Product not found');
      const [listedPrice] = (
        await buyerUnitPrices(tx, businessId, [product])
      ).values();
      const priced = await buyerQuantityPrices(
        tx,
        this.platformDb,
        businessId,
        [{ catalogProductId: id, quantity, listedPrice }],
      );
      return { productId: id, ...toBuyerPriceView(priced.get(id)!) };
    });
  }

  /**
   * The category facet for the storefront nav, with live counts. groupBy rather than
   * a query per category, which gets slower as the catalogue grows. A buyer limited
   * to some categories sees only those.
   */
  async categories() {
    this.requireBuyer();
    const groups = await this.tenantDb.withTenant(async (tx) =>
      tx.catalogProduct.groupBy({
        by: ['category'],
        where: await this.scope(tx),
        _count: { _all: true },
        orderBy: { category: 'asc' },
      }),
    );

    return groups.map((group) => ({
      category: group.category,
      count: group._count._all,
    }));
  }
}

const ORDER_BY: Record<
  NonNullable<BrowseCatalogQueryDto['sort']>,
  Prisma.CatalogProductOrderByWithRelationInput
> = {
  // No search-relevance ranking yet, so "relevance" means newest-first — the most
  // useful default for a restocking buyer, and honest about what it does.
  relevance: { createdAt: 'desc' },
  price_asc: { price: 'asc' },
  price_desc: { price: 'desc' },
  name_asc: { name: 'asc' },
};

/** Translate the optional min/max price bounds into a Prisma filter. */
function priceFilter(
  query: BrowseCatalogQueryDto,
): Pick<Prisma.CatalogProductWhereInput, 'price'> | null {
  const { minPrice, maxPrice } = query;
  if (minPrice === undefined && maxPrice === undefined) return null;
  return {
    price: {
      ...(minPrice !== undefined ? { gte: minPrice } : {}),
      ...(maxPrice !== undefined ? { lte: maxPrice } : {}),
    },
  };
}
