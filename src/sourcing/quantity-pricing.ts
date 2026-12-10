import { Prisma } from '@prisma/client';
import { blendedLine } from '../common/money';
import {
  AllocationCandidate,
  AllocationResult,
  PriceTier,
  allocateCheapest,
  priceTiers,
} from './allocation';
import { OFFER_FIELDS, Offer, eligibleOfferWhere } from './sourcing';

/**
 * Loading the offers a quantity can be allocated across, and pricing it.
 *
 * Platform plane only (withPlatform, runAsSystem, or a systemStep inside a tenant's
 * transaction): it reads supplier offers, their costs and Propanet's stored price per
 * offer, none of which a tenant context can see. Everything it returns that names a
 * supplier or a cost stays on the server; a buyer gets `BuyerQuantityPrice` only.
 *
 * Three queries for any number of products — offers, Propanet's per-offer prices
 * (joined in the first), and staff preferences — never one per product or per offer.
 */

/** An offer as allocation sees it: who, what it costs, how many, Propanet's price. */
export interface SourcingCandidate extends AllocationCandidate {
  offer: Offer;
  /** The offer's cost when Propanet priced it; differs from unitCost once it moved. */
  priceCostBasis: number | null;
}

/**
 * Every offer eligible to supply each catalogue product, as allocation candidates.
 *
 * Eligible = offered, its supplier in good standing (`listed`), and not lapsed. A
 * business is never sourced for its own order (`excludeBusinessId`). Products with no
 * eligible offer map to an empty list.
 */
export async function loadCandidates(
  tx: Prisma.TransactionClient,
  catalogProductIds: readonly string[],
  options: { excludeBusinessId?: string; now?: Date } = {},
): Promise<Map<string, SourcingCandidate[]>> {
  const ids = [...new Set(catalogProductIds)];
  const result = new Map<string, SourcingCandidate[]>(
    ids.map((id) => [id, []]),
  );
  if (ids.length === 0) return result;

  const [offers, sourcing] = await Promise.all([
    tx.product.findMany({
      where: {
        catalogProductId: { in: ids },
        ...eligibleOfferWhere(options.now),
        ...(options.excludeBusinessId
          ? { businessId: { not: options.excludeBusinessId } }
          : {}),
      },
      select: {
        ...OFFER_FIELDS,
        sellPrice: { select: { price: true, costBasis: true } },
      },
    }),
    tx.catalogProductSourcing.findMany({
      where: { catalogProductId: { in: ids } },
      select: { catalogProductId: true, preferredOfferId: true },
    }),
  ]);

  const preferred = new Map(
    sourcing.map((s) => [s.catalogProductId, s.preferredOfferId]),
  );
  for (const { sellPrice, ...offer } of offers) {
    const productId = offer.catalogProductId!;
    result.get(productId)!.push({
      offer,
      offerId: offer.id,
      supplierBusinessId: offer.businessId,
      unitCost: offer.price,
      available: offer.stock,
      preferred: preferred.get(productId) === offer.id,
      unitPrice: sellPrice?.price ?? null,
      priceCostBasis: sellPrice?.costBasis ?? null,
    });
  }
  return result;
}

/** What a buyer is told a quantity costs. Propanet's prices; no supplier, no cost. */
export interface BuyerQuantityPrice {
  requestedQuantity: number;
  /** Units Propanet can source for this buyer right now, across every offer. */
  availableQuantity: number;
  /** min(requested, available). Priced. */
  fulfilledQuantity: number;
  /** Units that cannot be sourced right now. Never priced. */
  remainingQuantity: number;
  /**
   * The covered units at each of Propanet's prices, cheapest first. SERVER-SIDE: kept on
   * the order line for Propanet; the buyer is shown one blended price (toBuyerPriceView).
   */
  tiers: PriceTier[];
  /** Total for the covered units: unitPrice × fulfilledQuantity, exactly. */
  lineTotal: number;
  /** One price for every unit, blended across the prices; null when nothing is covered. */
  unitPrice: number | null;
  /**
   * The cheapest supplier could not cover the whole quantity, so the price is blended
   * up from `startingUnitPrice`. The buyer is told: limited stock at the lower price.
   */
  blended: boolean;
  /** The price of the first units — what the catalogue lists. Null when nothing is covered. */
  startingUnitPrice: number | null;
}

/** What a buyer is shown: the blended price and why, never the parts it came from. */
export type BuyerPriceView = Omit<BuyerQuantityPrice, 'tiers'>;

export function toBuyerPriceView(price: BuyerQuantityPrice): BuyerPriceView {
  const { tiers: _tiers, ...view } = price;
  return view;
}

/** A buyer's price for a quantity, and the sourcing plan behind it (server-only). */
export interface QuantityPlan {
  buyer: BuyerQuantityPrice;
  /** Names suppliers and costs. Never returned to a tenant. */
  allocation: AllocationResult;
}

/**
 * Price `quantity` units of each product for a buyer: allocate across the cheapest
 * eligible offers, then sell each share at Propanet's stored price for its offer.
 *
 * An offer Propanet has not priced (none stored) sells at the product's own price —
 * `fallbackPrice`, the price the buyer sees on the catalogue — so an offer mapped
 * without a price can never undercut or overcharge what the product says. An offer
 * whose stored price is not above zero is not sold to buyers at all.
 */
export async function planBuyerQuantities(
  tx: Prisma.TransactionClient,
  items: readonly {
    catalogProductId: string;
    quantity: number;
    fallbackPrice: number;
  }[],
  options: { excludeBusinessId?: string } = {},
): Promise<Map<string, QuantityPlan>> {
  const candidates = await loadCandidates(
    tx,
    items.map((item) => item.catalogProductId),
    options,
  );

  const plans = new Map<string, QuantityPlan>();
  for (const item of items) {
    const sellable = (candidates.get(item.catalogProductId) ?? [])
      .map((c) => ({ ...c, unitPrice: c.unitPrice ?? item.fallbackPrice }))
      .filter((c) => c.unitPrice > 0);
    const allocation = allocateCheapest(sellable, item.quantity);
    plans.set(item.catalogProductId, {
      allocation,
      buyer: toBuyerQuantityPrice(
        allocation,
        sellable.reduce((sum, c) => sum + Math.max(0, c.available), 0),
      ),
    });
  }
  return plans;
}

function toBuyerQuantityPrice(
  allocation: AllocationResult,
  availableQuantity: number,
): BuyerQuantityPrice {
  const tiers = priceTiers(allocation.allocations);
  const line = tiers.length > 0 ? blendedLine(tiers) : null;
  return {
    requestedQuantity: allocation.requestedQuantity,
    availableQuantity,
    fulfilledQuantity: allocation.fulfilledQuantity,
    remainingQuantity: allocation.remainingQuantity,
    tiers,
    lineTotal: line?.lineTotal ?? 0,
    unitPrice: line?.unitPrice ?? null,
    blended: tiers.length > 1,
    startingUnitPrice: tiers[0]?.unitPrice ?? null,
  };
}
