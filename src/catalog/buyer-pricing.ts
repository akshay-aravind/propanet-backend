import { Prisma } from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import {
  BuyerQuantityPrice,
  QuantityPlan,
  planBuyerQuantities,
} from '../sourcing/quantity-pricing';

/**
 * The ONE place a buyer's price for a catalogue product is decided.
 *
 * Two questions, answered here and nowhere else:
 *
 *   - `buyerUnitPrices`: the price per unit a product is LISTED at — the first unit's
 *     price, shown on the catalogue and on My List.
 *   - `buyerQuantityPrices` / `planBuyerOrder`: what a QUANTITY costs. A product is
 *     supplied by several offers with limited stock; a quantity is allocated across
 *     the cheapest offers first and each share sells at Propanet's stored price for
 *     its offer (src/sourcing/quantity-pricing.ts). The basket, the product page and
 *     checkout all use these, so what a buyer is shown and what they are charged
 *     cannot drift apart.
 *
 * Pricing is expected to grow — customer-specific prices, negotiated contracts,
 * promotions — and each of those is a rule here in front of the stored prices. Which
 * rules, in what precedence, are business decisions not yet made
 * (docs/commercial-model.md, "Decisions"); the transaction and the buyer are passed in
 * so a rule can read a per-customer table without changing any caller.
 */
export function buyerUnitPrices(
  _tx: Prisma.TransactionClient,
  _buyerBusinessId: string,
  products: readonly { id: string; price: number }[],
): Promise<Map<string, number>> {
  // Asynchronous by contract: a customer-price rule will read the database.
  return Promise.resolve(
    new Map(products.map((product) => [product.id, product.price])),
  );
}

interface QuantityItem {
  catalogProductId: string;
  quantity: number;
  /** The product's listed price; what an offer Propanet has not priced sells at. */
  listedPrice: number;
}

/**
 * What each quantity costs this buyer, in Propanet's prices. Runs inside the buyer's
 * own transaction; the offers are read as Propanet (systemStep) and only the
 * buyer-safe result comes back — no supplier, offer or cost.
 */
export async function buyerQuantityPrices(
  tx: Prisma.TransactionClient,
  platformDb: PlatformDbService,
  buyerBusinessId: string,
  items: readonly QuantityItem[],
): Promise<Map<string, BuyerQuantityPrice>> {
  const plans = await planBuyerOrder(tx, platformDb, buyerBusinessId, items);
  return new Map([...plans].map(([id, plan]) => [id, plan.buyer]));
}

/**
 * The same pricing with the sourcing plan behind it, for checkout to snapshot. The
 * plan names suppliers and costs: it is written to Propanet's own tables and never
 * returned to the buyer.
 */
export function planBuyerOrder(
  tx: Prisma.TransactionClient,
  platformDb: PlatformDbService,
  buyerBusinessId: string,
  items: readonly QuantityItem[],
): Promise<Map<string, QuantityPlan>> {
  if (items.length === 0) {
    return Promise.resolve(new Map<string, QuantityPlan>());
  }
  return platformDb.systemStep(tx, () =>
    planBuyerQuantities(
      tx,
      items.map((item) => ({
        catalogProductId: item.catalogProductId,
        quantity: item.quantity,
        fallbackPrice: item.listedPrice,
      })),
      // A business that also sells is never sourced for its own order.
      { excludeBusinessId: buyerBusinessId },
    ),
  );
}
