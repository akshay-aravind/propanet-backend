import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CatalogProductStatus,
  PricingMethod,
  Prisma,
  ProductRequestStatus,
} from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { nextReference } from '../common/references';
import { round2 } from '../common/money';
import { PricingStrategy, marginFigures, sellPrice } from '../common/pricing';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { countsByParent, referenceSearch } from '../common/list-helpers';
import { OFFER_FIELDS, refreshAvailability } from './sourcing';
import { orNull } from '../common/product-template.dto';
import { rankOffers } from './allocation';
import { loadCandidates, planBuyerQuantities } from './quantity-pricing';
import {
  CreateCatalogProductDto,
  ListCatalogAdminQueryDto,
  PriceCatalogProductDto,
  UpdateCatalogProductDto,
} from './dto/catalog-admin.dto';

const PAGE_SIZES = { default: 25, max: 100 };

const CATALOG_ADMIN_FIELDS = {
  id: true,
  sku: true,
  name: true,
  category: true,
  description: true,
  unit: true,
  images: true,
  brand: true,
  packSize: true,
  gtin: true,
  specifications: true,
  status: true,
  listed: true,
  price: true,
  stock: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CatalogProductSelect;

const SOURCING_FIELDS = {
  preferredOfferId: true,
  pricingMethod: true,
  pricingValue: true,
  costBasis: true,
  pricedAt: true,
  pricedBy: true,
} satisfies Prisma.CatalogProductSourcingSelect;

/**
 * Propanet's catalogue, as staff run it: what Propanet sells, which supplier offers
 * supply it, which of them Propanet routes to by default, and the price buyers pay.
 *
 * The selling price is Propanet's decision, stored on the product and changed only
 * here. A pricing method (markup, margin, fixed or manual) and the supplier cost it
 * was applied to are recorded beside it for the next person — but a supplier
 * changing its cost never moves the buyer's price; this screen flags the drift
 * instead ("cost changed since priced"), and staff reprice.
 *
 * Platform plane throughout, and audited as platform events: which supplier supplies
 * what, at what cost, is Propanet's own business and in no tenant's feed.
 */
@Injectable()
export class CatalogAdminService {
  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Every category in the catalogue, listed products or not, with how many products
   * each holds and how many of those are listed. What staff pick from when naming a
   * product's category or the categories a buyer may buy from — matching is exact, so
   * reusing an existing name is what keeps a buyer's catalogue whole.
   */
  async categories() {
    return this.platformDb.withPlatform(async (tx) => {
      const [all, listed] = await Promise.all([
        tx.catalogProduct.groupBy({
          by: ['category'],
          _count: { _all: true },
          orderBy: { category: 'asc' },
        }),
        tx.catalogProduct.groupBy({
          by: ['category'],
          where: { listed: true },
          _count: { _all: true },
        }),
      ]);
      const listedCount = new Map(
        listed.map((group) => [group.category, group._count._all]),
      );
      return all.map((group) => ({
        category: group.category,
        count: group._count._all,
        listedCount: listedCount.get(group.category) ?? 0,
      }));
    });
  }

  async list(query: ListCatalogAdminQueryDto) {
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);
    const where: Prisma.CatalogProductWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.search ? catalogSearch(query.search) : {}),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.catalogProduct.count({ where, take: COUNT_CAP }),
        tx.catalogProduct.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            ...CATALOG_ADMIN_FIELDS,
            sourcing: {
              select: {
                ...SOURCING_FIELDS,
                preferredOffer: {
                  select: {
                    price: true,
                    listed: true,
                    business: { select: { id: true, name: true } },
                  },
                },
              },
            },
          },
        }),
      ]);
      // Counted for this page only (see countsByParent): offers are a 1M-row table.
      const offerCount = countsByParent(
        await tx.product.groupBy({
          by: ['catalogProductId'],
          where: {
            catalogProductId: { in: rows.map((row) => row.id) },
            listed: true,
          },
          _count: { _all: true },
        }),
        'catalogProductId',
      );

      // The offers behind each product on the page, in one query (not one per row).
      const candidates = await loadCandidates(
        tx,
        rows.map((row) => row.id),
      );

      return pageResult(
        rows.map(({ sourcing, ...product }) => {
          const offers = candidates.get(product.id) ?? [];
          const [first] = rankOffers(offers.filter((c) => c.available > 0));
          const currentCost = first?.unitCost ?? null;
          return {
            ...product,
            offerCount: offerCount(product.id),
            pricing: sourcing
              ? {
                  method: sourcing.pricingMethod,
                  value: sourcing.pricingValue,
                  costBasis: sourcing.costBasis,
                  pricedAt: sourcing.pricedAt,
                }
              : null,
            preferredSupplier: sourcing?.preferredOffer?.business ?? null,
            // The cost of the offer sourced first, and Propanet's margin on it.
            currentCost,
            // Some offer's cost has moved since Propanet priced it.
            costChanged: offers.some(
              (c) =>
                c.priceCostBasis !== null &&
                round2(c.priceCostBasis) !== round2(c.unitCost),
            ),
            margin:
              currentCost !== null
                ? marginFigures(product.price, currentCost)
                : null,
          };
        }),
        { total, page, limit },
      );
    });
  }

  async detail(id: string) {
    return this.platformDb.withPlatform((tx) => this.read(tx, id));
  }

  /**
   * Add a product to Propanet's catalogue — usually from a supplier's offer, which
   * becomes its first source and whose cost is the pricing basis. No offer is
   * preferred until staff say so: price decides, a preference only breaks a tie.
   *
   * What buyers will see is Propanet's own: the name and category staff confirm, a
   * Propanet code, and no supplier images or description unless staff write them.
   */
  async create(dto: CreateCatalogProductDto) {
    return this.platformDb.withPlatform((tx) => this.createIn(tx, dto));
  }

  /** create(), inside the caller's platform transaction (product requests use it). */
  async createIn(tx: Prisma.TransactionClient, dto: CreateCatalogProductDto) {
    const { employeeId } = this.context.getRequired();
    const offer = dto.offerId
      ? await tx.product.findUnique({
          where: { id: dto.offerId },
          select: OFFER_FIELDS,
        })
      : null;
    if (dto.offerId && !offer) {
      throw new NotFoundException('Offer not found');
    }
    if (offer?.catalogProductId) {
      throw new ConflictException(
        'That offer already supplies a catalogue product. Move it from there instead.',
      );
    }

    const price = sellPrice(offer?.price ?? null, dto.pricing);
    const status = dto.status ?? CatalogProductStatus.DRAFT;
    assertSellable(status, price);

    const sku = await nextReference(tx, 'catalogSku');
    const product = await tx.catalogProduct.create({
      data: {
        sku,
        name: dto.name,
        category: dto.category,
        description: dto.description ?? null,
        unit: dto.unit ?? offer?.unit ?? 'unit',
        images: dto.images ?? [],
        brand: orNull(dto.brand) ?? null,
        packSize: orNull(dto.packSize) ?? null,
        gtin: orNull(dto.gtin) ?? null,
        specifications: dto.specifications?.length
          ? dto.specifications.map((spec) => ({ ...spec }))
          : Prisma.DbNull,
        status,
        listed: status === CatalogProductStatus.ACTIVE,
        price,
        sourcing: {
          create: {
            pricingMethod: dto.pricing.method,
            pricingValue: dto.pricing.value,
            costBasis: offer?.price ?? null,
            pricedBy: employeeId,
          },
        },
      },
      select: { id: true },
    });

    if (offer) {
      await tx.product.update({
        where: { id: offer.id },
        data: { catalogProductId: product.id },
      });
      await storeOfferPrices(tx, product.id, [offer], dto.pricing, employeeId);
      await refreshAvailability(tx, [product.id]);
      await closeOfferRequest(tx, offer.id, product.id, employeeId);
    }

    await this.audit.record(tx, {
      actorType: 'employee',
      actorId: employeeId,
      businessId: null,
      action: 'catalog.create',
      resource: 'catalog_product',
      resourceId: product.id,
      after: {
        sku,
        name: dto.name,
        price,
        status,
        pricing: { ...dto.pricing },
        costBasis: offer?.price ?? null,
        offerId: offer?.id ?? null,
      },
    });

    return this.read(tx, product.id);
  }

  /** Edit what buyers see: name, category, description, unit, images, listing. */
  async update(id: string, dto: UpdateCatalogProductDto) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const before = await tx.catalogProduct.findUnique({
        where: { id },
        select: CATALOG_ADMIN_FIELDS,
      });
      if (!before) throw new NotFoundException('Catalogue product not found');

      const status = dto.status ?? before.status;
      assertSellable(status, before.price);

      await tx.catalogProduct.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.category !== undefined ? { category: dto.category } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
          ...(dto.unit !== undefined ? { unit: dto.unit } : {}),
          ...(dto.images !== undefined ? { images: dto.images } : {}),
          ...(dto.brand !== undefined ? { brand: orNull(dto.brand) } : {}),
          ...(dto.packSize !== undefined
            ? { packSize: orNull(dto.packSize) }
            : {}),
          ...(dto.gtin !== undefined ? { gtin: orNull(dto.gtin) } : {}),
          ...(dto.specifications !== undefined
            ? {
                specifications: dto.specifications.length
                  ? dto.specifications.map((spec) => ({ ...spec }))
                  : Prisma.DbNull,
              }
            : {}),
          status,
          listed: status === CatalogProductStatus.ACTIVE,
        },
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: null,
        action: 'catalog.update',
        resource: 'catalog_product',
        resourceId: id,
        before: pick(before, Object.keys(dto)),
        after: { ...dto },
      });
      return this.read(tx, id);
    });
  }

  /**
   * Set Propanet's selling prices, by a method applied to supplier costs or by hand.
   *
   * The method is applied to EVERY offer supplying the product, each from its own
   * cost, and each result stored (catalog_offer_prices): a quantity that runs past
   * the cheapest offer's stock is sold at the next offer's price. By hand (MANUAL),
   * every offer sells at the one price. The product's listed price is then the
   * price of the offer sourced first.
   *
   * Audited with the prices before and after, the method, and the costs they were
   * derived from.
   */
  async price(id: string, dto: PriceCatalogProductDto) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      // Lock the product: two staff repricing at once must not both read the old
      // price and both believe theirs replaced it.
      await tx.$queryRaw`SELECT "id" FROM "catalog_products" WHERE "id" = ${id} FOR UPDATE`;
      const product = await tx.catalogProduct.findUnique({
        where: { id },
        select: {
          ...CATALOG_ADMIN_FIELDS,
          sourcing: { select: SOURCING_FIELDS },
        },
      });
      if (!product) throw new NotFoundException('Catalogue product not found');
      if (
        dto.expectedPrice !== undefined &&
        round2(dto.expectedPrice) !== round2(product.price)
      ) {
        throw new ConflictException({
          message:
            'The price was changed by someone else while you were editing. Review it and try again.',
          details: { currentPrice: product.price },
        });
      }

      const mapped = await tx.product.findMany({
        where: { catalogProductId: id },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          price: true,
          sellPrice: { select: { price: true } },
        },
      });
      if (dto.costOfferId && !mapped.some((o) => o.id === dto.costOfferId)) {
        throw new BadRequestException(
          'Price from an offer that supplies this product',
        );
      }
      if (mapped.length === 0 && dto.method !== PricingMethod.MANUAL) {
        throw new BadRequestException(
          'No supplier offer supplies this product, so there is no cost to price from. Map an offer, or set the price manually.',
        );
      }

      const offerPrices = await storeOfferPrices(
        tx,
        id,
        mapped,
        dto,
        employeeId,
      );

      // The listed price: the stored price of the offer sourced first, once
      // availability is refreshed below. Until then (and when no priced offer is
      // available) the product carries the price of the cost basis — the offer the
      // editor chose, else the one sourced first, else any — or the manual price.
      const [first] = rankOffers(
        (await loadCandidates(tx, [id]))
          .get(id)!
          .filter((c) => c.available > 0),
      );
      const basis =
        mapped.find((o) => o.id === dto.costOfferId) ??
        mapped.find((o) => o.id === first?.offerId) ??
        mapped[0] ??
        null;
      const cost = basis?.price ?? null;
      await tx.catalogProduct.update({
        where: { id },
        data: { price: sellPrice(cost, dto) },
      });
      await refreshAvailability(tx, [id]);
      const { price } = await tx.catalogProduct.findUniqueOrThrow({
        where: { id },
        select: { price: true },
      });
      assertSellable(product.status, price);

      await tx.catalogProductSourcing.upsert({
        where: { catalogProductId: id },
        create: {
          catalogProductId: id,
          pricingMethod: dto.method,
          pricingValue: dto.value,
          costBasis: cost,
          pricedBy: employeeId,
        },
        update: {
          pricingMethod: dto.method,
          pricingValue: dto.value,
          costBasis: cost,
          pricedAt: new Date(),
          pricedBy: employeeId,
        },
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: null,
        action: 'catalog.reprice',
        resource: 'catalog_product',
        resourceId: id,
        before: {
          price: product.price,
          method: product.sourcing?.pricingMethod ?? null,
          value: product.sourcing?.pricingValue ?? null,
          costBasis: product.sourcing?.costBasis ?? null,
          offerPrices: mapped.map((o) => ({
            offerId: o.id,
            price: o.sellPrice?.price ?? null,
          })),
        },
        after: {
          price,
          method: dto.method,
          value: dto.value,
          costBasis: cost,
          costOfferId: basis?.id ?? null,
          offerPrices,
        },
      });
      return this.read(tx, id);
    });
  }

  /**
   * Make a supplier's offer a source for this product — moving it from another
   * product if it supplied one. It is priced on the spot by the product's own
   * pricing method, from its own cost, so it never sells unpriced.
   */
  async mapOffer(id: string, offerId: string) {
    return this.platformDb.withPlatform((tx) =>
      this.mapOfferIn(tx, id, offerId),
    );
  }

  /** mapOffer(), inside the caller's platform transaction. */
  async mapOfferIn(tx: Prisma.TransactionClient, id: string, offerId: string) {
    const { employeeId } = this.context.getRequired();
    const product = await tx.catalogProduct.findUnique({
      where: { id },
      select: {
        id: true,
        price: true,
        sourcing: { select: SOURCING_FIELDS },
      },
    });
    if (!product) throw new NotFoundException('Catalogue product not found');
    const offer = await tx.product.findUnique({
      where: { id: offerId },
      select: {
        id: true,
        catalogProductId: true,
        businessId: true,
        price: true,
      },
    });
    if (!offer) throw new NotFoundException('Offer not found');
    if (offer.catalogProductId === id) return this.read(tx, id);

    const previous = offer.catalogProductId;
    await tx.product.update({
      where: { id: offerId },
      data: { catalogProductId: id },
    });
    if (previous) {
      // It no longer supplies its old product, so it cannot be preferred there.
      await tx.catalogProductSourcing.updateMany({
        where: { catalogProductId: previous, preferredOfferId: offerId },
        data: { preferredOfferId: null },
      });
    }
    // A product with no pricing record yet (one from before stored pricing) is
    // priced by hand at its current price, so the new offer sells at that.
    const strategy = product.sourcing
      ? {
          method: product.sourcing.pricingMethod,
          value: product.sourcing.pricingValue,
        }
      : { method: PricingMethod.MANUAL, value: product.price };
    if (!product.sourcing) {
      await tx.catalogProductSourcing.create({
        data: {
          catalogProductId: id,
          pricingMethod: strategy.method,
          pricingValue: strategy.value,
          pricedBy: employeeId,
        },
      });
    }
    const [offerPrice] = await storeOfferPrices(
      tx,
      id,
      [offer],
      strategy,
      employeeId,
    );
    await refreshAvailability(tx, [id, previous]);
    await closeOfferRequest(tx, offerId, id, employeeId);

    await this.audit.record(tx, {
      actorType: 'employee',
      actorId: employeeId,
      businessId: null,
      action: 'catalog.map_offer',
      resource: 'catalog_product',
      resourceId: id,
      before: { offerId, catalogProductId: previous },
      after: {
        offerId,
        catalogProductId: id,
        supplierBusinessId: offer.businessId,
        sellPrice: offerPrice.price,
      },
    });
    return this.read(tx, id);
  }

  /** Stop sourcing this product from an offer. */
  async unmapOffer(id: string, offerId: string) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const { count } = await tx.product.updateMany({
        where: { id: offerId, catalogProductId: id },
        data: { catalogProductId: null },
      });
      if (count !== 1) {
        throw new NotFoundException('That offer does not supply this product');
      }
      await tx.catalogProductSourcing.updateMany({
        where: { catalogProductId: id, preferredOfferId: offerId },
        data: { preferredOfferId: null },
      });
      await tx.catalogOfferPrice.deleteMany({ where: { offerId } });
      await refreshAvailability(tx, [id]);
      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: null,
        action: 'catalog.unmap_offer',
        resource: 'catalog_product',
        resourceId: id,
        after: { offerId },
      });
      return this.read(tx, id);
    });
  }

  /**
   * Choose the offer that wins a tie: when two offers cost the same, the preferred one
   * is sourced first. It never outranks a cheaper offer (null = no preference; the
   * offer id breaks ties).
   */
  async setPreferred(id: string, offerId: string | null) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const product = await tx.catalogProduct.findUnique({
        where: { id },
        select: {
          id: true,
          price: true,
          sourcing: { select: SOURCING_FIELDS },
        },
      });
      if (!product) throw new NotFoundException('Catalogue product not found');
      if (offerId) {
        const offer = await tx.product.findFirst({
          where: { id: offerId, catalogProductId: id },
          select: { id: true },
        });
        if (!offer) {
          throw new BadRequestException(
            'Prefer an offer that supplies this product',
          );
        }
      }
      await tx.catalogProductSourcing.upsert({
        where: { catalogProductId: id },
        create: {
          catalogProductId: id,
          preferredOfferId: offerId,
          pricingMethod: PricingMethod.MANUAL,
          pricingValue: product.price,
          pricedBy: employeeId,
        },
        update: { preferredOfferId: offerId },
      });
      // A tie between the first offers can change which one is sourced first.
      await refreshAvailability(tx, [id]);
      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: null,
        action: 'catalog.prefer_offer',
        resource: 'catalog_product',
        resourceId: id,
        before: {
          preferredOfferId: product.sourcing?.preferredOfferId ?? null,
        },
        after: { preferredOfferId: offerId },
      });
      return this.read(tx, id);
    });
  }

  /**
   * What `quantity` units would cost Propanet and sell for, split across the offers
   * the way checkout would split them today. A staff preview: it names suppliers.
   */
  async allocationPreview(id: string, quantity: number) {
    return this.platformDb.withPlatform(async (tx) => {
      const product = await tx.catalogProduct.findUnique({
        where: { id },
        select: { id: true, price: true },
      });
      if (!product) throw new NotFoundException('Catalogue product not found');

      const candidates = (await loadCandidates(tx, [id])).get(id)!;
      const plan = (
        await planBuyerQuantities(tx, [
          { catalogProductId: id, quantity, fallbackPrice: product.price },
        ])
      ).get(id)!;
      const offers = new Map(candidates.map((c) => [c.offerId, c.offer]));
      const names = await supplierNames(
        tx,
        plan.allocation.allocations.map((a) => a.supplierBusinessId),
      );

      return {
        ...plan.buyer,
        totalCost: plan.allocation.totalCost,
        effectiveUnitCost: plan.allocation.effectiveUnitCost,
        margin:
          plan.allocation.fulfilledQuantity > 0
            ? marginFigures(plan.buyer.lineTotal, plan.allocation.totalCost)
            : null,
        allocations: plan.allocation.allocations.map((share) => ({
          ...share,
          supplier: names.get(share.supplierBusinessId) ?? null,
          offer: {
            id: share.offerId,
            name: offers.get(share.offerId)?.name ?? null,
            sku: offers.get(share.offerId)?.sku ?? null,
          },
        })),
      };
    });
  }

  /**
   * One product with its sourcing and every offer supplying it, in sourcing order:
   * each offer's cost, Propanet's stored price for it, its place in the queue, and
   * the margin between.
   */
  private async read(tx: Prisma.TransactionClient, id: string) {
    const row = await tx.catalogProduct.findUnique({
      where: { id },
      select: {
        ...CATALOG_ADMIN_FIELDS,
        sourcing: { select: SOURCING_FIELDS },
        offers: {
          orderBy: [{ listed: 'desc' }, { price: 'asc' }, { id: 'asc' }],
          select: {
            ...OFFER_FIELDS,
            business: { select: { id: true, name: true } },
            sellPrice: {
              select: { price: true, costBasis: true, pricedAt: true },
            },
          },
        },
      },
    });
    if (!row) throw new NotFoundException('Catalogue product not found');
    const orderLineCount = await tx.orderLine.count({
      where: { catalogProductId: id },
    });

    const now = new Date();
    const { offers, sourcing, ...product } = row;
    const isEligible = (offer: { listed: boolean; validUntil: Date | null }) =>
      offer.listed && (offer.validUntil === null || offer.validUntil > now);
    // Sourcing order among the offers checkout could draw on now (allocation.ts).
    const queue = rankOffers(
      offers
        .filter((offer) => isEligible(offer) && offer.stock > 0)
        .map((offer) => ({
          offerId: offer.id,
          supplierBusinessId: offer.businessId,
          unitCost: offer.price,
          available: offer.stock,
          preferred: sourcing?.preferredOfferId === offer.id,
        })),
    ).map((candidate) => candidate.offerId);

    const ranked = [...offers].sort(
      (a, b) => rankIn(queue, a.id) - rankIn(queue, b.id),
    );
    return {
      ...product,
      pricing: sourcing,
      orderLineCount,
      offers: ranked.map(({ business, sellPrice, ...offer }) => {
        const unitPrice = sellPrice?.price ?? null;
        return {
          ...offer,
          supplier: business,
          preferred: sourcing?.preferredOfferId === offer.id,
          // What sourcing would consider: offered, supplier in good standing, not lapsed.
          eligible: isEligible(offer),
          // 1 = sourced first. Null: not eligible, or no stock.
          priority: queue.includes(offer.id)
            ? queue.indexOf(offer.id) + 1
            : null,
          // Propanet's stored price for units from this offer, and what it was
          // priced from. A cost that has moved since is flagged for repricing.
          sellPrice: unitPrice,
          sellPriceCostBasis: sellPrice?.costBasis ?? null,
          sellPricedAt: sellPrice?.pricedAt ?? null,
          costChanged:
            sellPrice?.costBasis !== null &&
            sellPrice?.costBasis !== undefined &&
            round2(sellPrice.costBasis) !== round2(offer.price),
          margin: marginFigures(unitPrice ?? product.price, offer.price),
        };
      }),
    };
  }
}

/** Position in the sourcing queue; offers outside it sort after, in their order. */
function rankIn(queue: readonly string[], offerId: string): number {
  const at = queue.indexOf(offerId);
  return at === -1 ? Number.MAX_SAFE_INTEGER : at;
}

/**
 * Store Propanet's price for units from each offer: the strategy applied to the
 * offer's own cost (MANUAL: the one price for all). Replaces any earlier price.
 */
export async function storeOfferPrices(
  tx: Prisma.TransactionClient,
  catalogProductId: string,
  offers: readonly { id: string; price: number }[],
  strategy: PricingStrategy,
  pricedBy: string,
): Promise<{ offerId: string; price: number; costBasis: number }[]> {
  const priced = offers.map((offer) => ({
    offerId: offer.id,
    price: sellPrice(offer.price, strategy),
    costBasis: offer.price,
  }));
  for (const row of priced) {
    await tx.catalogOfferPrice.upsert({
      where: { offerId: row.offerId },
      create: { ...row, catalogProductId, pricedBy },
      update: { ...row, catalogProductId, pricedBy, pricedAt: new Date() },
    });
  }
  return priced;
}

async function supplierNames(
  tx: Prisma.TransactionClient,
  businessIds: readonly string[],
): Promise<Map<string, { id: string; name: string }>> {
  const rows = await tx.business.findMany({
    where: { id: { in: [...new Set(businessIds)] } },
    select: { id: true, name: true },
  });
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Staff search: the Propanet code exactly (the unique index), otherwise a substring
 * of the name or code.
 */
function catalogSearch(search: string): Prisma.CatalogProductWhereInput {
  const byCode = referenceSearch(search, 'PN', 'sku');
  if (typeof byCode.sku === 'string') return { sku: byCode.sku };
  const term = search.trim();
  // A barcode typed or scanned: match it exactly (spaces and dashes dropped).
  const barcode = term.replace(/[\s-]/g, '');
  if (/^\d{8,14}$/.test(barcode)) return { gtin: barcode };
  return {
    OR: [
      { name: { contains: term, mode: 'insensitive' } },
      { sku: { contains: term, mode: 'insensitive' } },
      { brand: { contains: term, mode: 'insensitive' } },
    ],
  };
}

/** A listed product needs a price a buyer can be charged. */
function assertSellable(status: CatalogProductStatus, price: number): void {
  if (status === CatalogProductStatus.ACTIVE && !(price > 0)) {
    throw new BadRequestException(
      'Set a selling price above zero before listing this product',
    );
  }
}

function pick<T extends object>(
  row: T,
  keys: string[],
): Record<string, unknown> {
  return Object.fromEntries(
    keys
      .filter((key) => key in row)
      .map((key) => [key, (row as Record<string, unknown>)[key]]),
  );
}

/**
 * An offer made before product requests carries a pending request (migration
 * 20261114130000). Assigning that offer to a catalogue product here — from the offers
 * screen rather than the request queue — answers the request, so it is closed as
 * approved instead of waiting in the queue for a decision already made.
 */
async function closeOfferRequest(
  tx: Prisma.TransactionClient,
  offerId: string,
  catalogProductId: string,
  employeeId: string,
): Promise<void> {
  await tx.productRequest.updateMany({
    where: { offerId, status: ProductRequestStatus.PENDING },
    data: {
      status: ProductRequestStatus.APPROVED,
      catalogProductId,
      decidedBy: employeeId,
      decidedAt: new Date(),
    },
  });
}
