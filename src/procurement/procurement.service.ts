import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { requireCapability } from '../tenant/capabilities';
import { AuditService } from '../common/audit/audit.service';
import { CATALOG_FIELDS, toCatalogItem } from '../catalog/catalog.service';
import { buyerQuantityPrices, buyerUnitPrices } from '../catalog/buyer-pricing';
import { buyerCatalogScope } from '../catalog/buyer-scope';
import { totalsOfLines } from '../common/money';
import { PlatformDbService } from '../tenant/platform-db.service';
import { BuyerQuantityPrice } from '../sourcing/quantity-pricing';

// A basket line is a restock quantity, not a warehouse transfer. The cap is a
// sanity bound that turns a fat-fingered "10000" into a validation error rather
// than a five-figure order.
const MAX_BASKET_QUANTITY = 10_000;

/**
 * The buyer's own catalogue-adjacent state: the standing replenishment list
 * ("My List") and the working basket.
 *
 * Both are strictly single-tenant, and both hold Propanet products — the buyer never
 * references a supplier's offer. Every read re-resolves the product through the
 * catalogue: a product Propanet has since unlisted drops out instead of breaking the
 * page or, worse, quietly pricing an order from a stale row.
 */
@Injectable()
export class ProcurementService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly platformDb: PlatformDbService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  // ── My List ────────────────────────────────────────────────────────────────

  /**
   * The buyer's saved products, joined to the live catalogue.
   *
   * Rows whose product is no longer listed are reported separately rather than
   * silently dropped: the buyer saved it deliberately, and "3 items are no longer
   * available" is information, whereas a list that quietly shrinks is a bug report.
   */
  async getList() {
    const businessId = this.buyer();

    return this.tenantDb.withTenant(async (tx) => {
      const saved = await tx.procurementListItem.findMany({
        where: { businessId },
        orderBy: { createdAt: 'desc' },
        select: { catalogProductId: true, createdAt: true },
      });
      if (saved.length === 0) return { items: [], unavailableCount: 0 };

      const products = await tx.catalogProduct.findMany({
        where: {
          id: { in: saved.map((s) => s.catalogProductId) },
          ...(await buyerCatalogScope(tx, businessId)),
        },
        select: CATALOG_FIELDS,
      });
      const prices = await buyerUnitPrices(tx, businessId, products);
      const byId = new Map(products.map((p) => [p.id, p]));

      const items = saved
        .map((s) => {
          const product = byId.get(s.catalogProductId);
          return product
            ? {
                savedAt: s.createdAt,
                product: toCatalogItem({
                  ...product,
                  price: prices.get(product.id) ?? product.price,
                }),
              }
            : null;
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);

      return {
        items,
        unavailableCount: saved.length - items.length,
      };
    });
  }

  async addToList(productId: string) {
    const businessId = this.buyer();

    return this.tenantDb.withTenant(async (tx) => {
      await this.assertAvailable(tx, businessId, productId);

      // Idempotent: saving something already saved is a no-op, not a 409. The
      // client is a star icon that can be double-tapped.
      await tx.procurementListItem.upsert({
        where: {
          businessId_catalogProductId: {
            businessId,
            catalogProductId: productId,
          },
        },
        create: { businessId, catalogProductId: productId },
        update: {},
      });

      await this.audit.logTenantAction(tx, {
        action: 'procurement.list_add',
        resource: 'procurement_list_item',
        resourceId: productId,
      });

      return { productId, saved: true };
    });
  }

  async removeFromList(productId: string) {
    const businessId = this.buyer();

    return this.tenantDb.withTenant(async (tx) => {
      // deleteMany, not delete: removing something already gone should be a no-op,
      // not a P2025 the caller has to interpret.
      const { count } = await tx.procurementListItem.deleteMany({
        where: { businessId, catalogProductId: productId },
      });

      if (count > 0) {
        await this.audit.logTenantAction(tx, {
          action: 'procurement.list_remove',
          resource: 'procurement_list_item',
          resourceId: productId,
        });
      }

      return { productId, saved: false };
    });
  }

  // ── Basket ─────────────────────────────────────────────────────────────────

  /** The basket, priced from the live catalogue at the moment it is read. */
  async getCart() {
    const businessId = this.buyer();
    return this.tenantDb.withTenant((tx) => this.loadCart(tx, businessId));
  }

  /**
   * Set the quantity for one product. `quantity: 0` removes the line, so the client
   * has a single idempotent call for add / change / remove rather than three that
   * can disagree about what is in the basket.
   */
  async setCartItem(productId: string, quantity: number) {
    const businessId = this.buyer();

    if (quantity < 0 || quantity > MAX_BASKET_QUANTITY) {
      throw new BadRequestException(
        `Quantity must be between 0 and ${MAX_BASKET_QUANTITY}`,
      );
    }

    return this.tenantDb.withTenant(async (tx) => {
      if (quantity === 0) {
        await tx.cartItem.deleteMany({
          where: { businessId, catalogProductId: productId },
        });
        return this.loadCart(tx, businessId);
      }

      await this.assertAvailable(tx, businessId, productId);

      await tx.cartItem.upsert({
        where: {
          businessId_catalogProductId: {
            businessId,
            catalogProductId: productId,
          },
        },
        create: { businessId, catalogProductId: productId, quantity },
        update: { quantity },
      });

      return this.loadCart(tx, businessId);
    });
  }

  async clearCart() {
    const businessId = this.buyer();
    return this.tenantDb.withTenant(async (tx) => {
      await tx.cartItem.deleteMany({ where: { businessId } });
      return this.loadCart(tx, businessId);
    });
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /** The caller's business, once it is confirmed to be one that buys. */
  private buyer(): string {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'buy');
    return ctx.businessId;
  }

  /**
   * Read and price the basket. Shared by every mutation so the client always gets
   * the whole new basket back and never has to reconcile a partial response against
   * what it thought it had.
   *
   * Each line is priced for its QUANTITY: the cheapest offers' stock is used first,
   * and units past it are priced at the next offer's price (buyer-pricing.ts). The
   * buyer sees the average per unit, the parts it is made of, and how many units
   * cannot be supplied right now — never a supplier, and never the cheapest price
   * stretched over units it does not cover.
   */
  private async loadCart(tx: Prisma.TransactionClient, businessId: string) {
    const rows = await tx.cartItem.findMany({
      where: { businessId },
      orderBy: { updatedAt: 'desc' },
      select: { catalogProductId: true, quantity: true },
    });
    if (rows.length === 0) return emptyCart(this.taxRate);

    const products = await tx.catalogProduct.findMany({
      where: {
        id: { in: rows.map((r) => r.catalogProductId) },
        // A line outside the buyer's categories (set after it was basketed) is
        // reported unavailable, like an unlisted one; checkout refuses it.
        ...(await buyerCatalogScope(tx, businessId)),
      },
      select: CATALOG_FIELDS,
    });
    const listed = await buyerUnitPrices(tx, businessId, products);
    const byId = new Map(products.map((p) => [p.id, p]));

    const priced = await buyerQuantityPrices(
      tx,
      this.platformDb,
      businessId,
      rows
        .filter((row) => byId.has(row.catalogProductId))
        .map((row) => ({
          catalogProductId: row.catalogProductId,
          quantity: row.quantity,
          listedPrice:
            listed.get(row.catalogProductId) ??
            byId.get(row.catalogProductId)!.price,
        })),
    );

    const items: CartLine[] = [];
    const unavailable: { productId: string }[] = [];

    for (const row of rows) {
      const product = byId.get(row.catalogProductId);
      const pricing = priced.get(row.catalogProductId);
      if (!product || !pricing) {
        // Unlisted since it was added. Surfaced, not silently dropped — the buyer
        // needs to know why their total changed.
        unavailable.push({ productId: row.catalogProductId });
        continue;
      }
      items.push({
        product: toCatalogItem({
          ...product,
          price: listed.get(product.id) ?? product.price,
        }),
        quantity: row.quantity,
        // The quantity is what the buyer asked for; `inStock` says whether
        // Propanet's sources can currently meet it. Checkout, not the basket, is
        // where that becomes an error.
        inStock: pricing.remainingQuantity === 0,
        // For the units that can be supplied; a short line says how short.
        lineTotal: pricing.lineTotal,
        pricing: toCartPricing(pricing),
      });
    }

    const totals = totalsOfLines(
      items.map((item) => item.lineTotal),
      this.taxRate,
    );

    return { items, unavailable, totals, taxRate: this.taxRate };
  }

  /**
   * Confirm a product is in this buyer's catalogue before it can be saved or
   * basketed: listed, and within the business's categories if Propanet set any.
   *
   * The foreign key alone is not enough: FK checks are not subject to RLS, so a
   * buyer could otherwise hold a row pointing at a draft product it was never shown.
   */
  private async assertAvailable(
    tx: Prisma.TransactionClient,
    businessId: string,
    productId: string,
  ): Promise<void> {
    const product = await tx.catalogProduct.findFirst({
      where: { id: productId, ...(await buyerCatalogScope(tx, businessId)) },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('Product not found');
  }

  private get taxRate(): number {
    return this.config.get<number>('taxRate') ?? 0;
  }
}

export interface CartLine {
  product: ReturnType<typeof toCatalogItem>;
  quantity: number;
  inStock: boolean;
  lineTotal: number;
  pricing: CartLinePricing;
}

/** How a quantity is priced, in Propanet's prices. Shared with the product page. */
export type CartLinePricing = Omit<
  BuyerQuantityPrice,
  'requestedQuantity' | 'tiers'
>;

export function toCartPricing(price: BuyerQuantityPrice): CartLinePricing {
  return {
    availableQuantity: price.availableQuantity,
    fulfilledQuantity: price.fulfilledQuantity,
    remainingQuantity: price.remainingQuantity,
    lineTotal: price.lineTotal,
    unitPrice: price.unitPrice,
    blended: price.blended,
    startingUnitPrice: price.startingUnitPrice,
  };
}

function emptyCart(taxRate: number) {
  return {
    items: [],
    unavailable: [],
    totals: { subtotal: 0, taxTotal: 0, total: 0 },
    taxRate,
  };
}
