import { effectiveUnit, lineTotal, round2 } from '../common/money';

/**
 * How a quantity of one catalogue product is split across the supplier offers that
 * supply it. PURE: no database, no clock — the callers load the eligible offers
 * (sourcing.ts / quantity-pricing.ts) and this decides.
 *
 * A product is not owned by a supplier. Any number of offers may supply it, each at
 * its own cost and with its own stock, and the cheapest offer only covers the units
 * it actually has. So a quantity is allocated cheapest first:
 *
 *   requested 150;  A has 100 @ 10,  B has 100 @ 12
 *   → 100 from A (1,000) + 50 from B (600) = 1,600, an effective 10.67 per unit
 *
 * Priority is by cost, then — only between offers at the SAME cost — the offer staff
 * marked preferred, then the offer id. There is deliberately no rule that pins a
 * product to one supplier: when the cheapest offer runs out or lapses, the next one
 * simply moves up.
 *
 * Minimum order quantities are NOT applied here: a share below an offer's minimum is
 * planned anyway and flagged to staff, who agree it with the supplier or re-plan.
 * Whether minimums should reshape the allocation is an open business decision
 * (docs/commercial-model.md).
 */

/** One offer the allocation may draw on. */
export interface AllocationCandidate {
  offerId: string;
  supplierBusinessId: string;
  /** The supplier's cost to Propanet, per unit. */
  unitCost: number;
  /** Units this offer can supply now. Zero or less is skipped. */
  available: number;
  /** Staff's preferred offer for the product — wins a tie on cost, nothing more. */
  preferred?: boolean;
  /** Propanet's stored selling price for units from this offer, when pricing a buyer. */
  unitPrice?: number | null;
}

/** One share of the quantity: these units, from this offer. */
export interface Allocation {
  offerId: string;
  supplierBusinessId: string;
  quantity: number;
  unitCost: number;
  /** quantity × unitCost, rounded once (money.ts). */
  lineCost: number;
  unitPrice: number | null;
}

export interface AllocationResult {
  requestedQuantity: number;
  /** Units the eligible offers can cover — at most the requested quantity. */
  fulfilledQuantity: number;
  /** Units no eligible offer can supply right now. */
  remainingQuantity: number;
  /** Sum of the shares' rounded costs. */
  totalCost: number;
  /** totalCost / fulfilledQuantity, unrounded; null when nothing is covered. */
  effectiveUnitCost: number | null;
  allocations: Allocation[];
}

/**
 * The offers in sourcing priority: cheapest first; at equal cost the preferred
 * offer, then the lower id (any stable key would do — the id keeps it deterministic
 * across requests and processes). Returns a new array.
 */
export function rankOffers<T extends AllocationCandidate>(
  candidates: readonly T[],
): T[] {
  return [...candidates].sort(
    (a, b) =>
      round2(a.unitCost) - round2(b.unitCost) ||
      Number(Boolean(b.preferred)) - Number(Boolean(a.preferred)) ||
      (a.offerId < b.offerId ? -1 : a.offerId > b.offerId ? 1 : 0),
  );
}

/**
 * Allocate `requestedQuantity` across `candidates`, cheapest first, never taking more
 * from an offer than it has. Whatever the offers cannot cover is reported as
 * `remainingQuantity` — never priced, never hidden.
 */
export function allocateCheapest(
  candidates: readonly AllocationCandidate[],
  requestedQuantity: number,
): AllocationResult {
  if (!Number.isInteger(requestedQuantity) || requestedQuantity < 0) {
    throw new RangeError('The quantity must be a whole number of units');
  }

  const allocations: Allocation[] = [];
  let remaining = requestedQuantity;

  for (const offer of rankOffers(candidates)) {
    if (remaining === 0) break;
    const available = Math.max(0, Math.floor(offer.available));
    if (available === 0) continue;

    const quantity = Math.min(available, remaining);
    allocations.push({
      offerId: offer.offerId,
      supplierBusinessId: offer.supplierBusinessId,
      quantity,
      unitCost: offer.unitCost,
      lineCost: lineTotal({ quantity, unitPrice: offer.unitCost }),
      unitPrice: offer.unitPrice ?? null,
    });
    remaining -= quantity;
  }

  const fulfilledQuantity = requestedQuantity - remaining;
  const totalCost = round2(allocations.reduce((sum, a) => sum + a.lineCost, 0));
  return {
    requestedQuantity,
    fulfilledQuantity,
    remainingQuantity: remaining,
    totalCost,
    effectiveUnitCost: effectiveUnit(totalCost, fulfilledQuantity),
    allocations,
  };
}

/** A run of units at one of Propanet's prices — what a buyer's breakdown shows. */
export interface PriceTier {
  quantity: number;
  unitPrice: number;
}

/**
 * The buyer's view of an allocation: units grouped by Propanet's price, cheapest
 * first. Shares that sell at the same price are merged, so a breakdown never shows
 * more steps than there are prices — and never which offer or supplier a step is.
 *
 * Every share must carry a price; the caller decides what an unpriced offer sells at.
 */
export function priceTiers(allocations: readonly Allocation[]): PriceTier[] {
  const byPrice = new Map<number, number>();
  for (const share of allocations) {
    if (share.unitPrice === null) {
      throw new Error(
        'Every share must be priced before it is shown to a buyer',
      );
    }
    const price = round2(share.unitPrice);
    byPrice.set(price, (byPrice.get(price) ?? 0) + share.quantity);
  }
  return [...byPrice.entries()]
    .sort(([a], [b]) => a - b)
    .map(([unitPrice, quantity]) => ({ quantity, unitPrice }));
}
