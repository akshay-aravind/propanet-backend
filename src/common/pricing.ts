import { BadRequestException } from '@nestjs/common';
import { PricingMethod } from '@prisma/client';
import { round2 } from './money';

/**
 * How Propanet turns a supplier's cost into its own selling price.
 *
 * This is a CALCULATOR, not a source of truth. Whatever it returns is stored — on the
 * catalogue product, or on a quote line — and buyers are charged the stored number.
 * Nothing recomputes a buyer's price from a supplier's cost at read time, so a
 * supplier repricing its offer, or Propanet changing its method, never moves a price
 * already shown or agreed. That is why a new strategy (tiered, promotional,
 * customer-specific) is a new case here plus, at most, a new resolver in front of the
 * stored price (see catalog/buyer-pricing.ts) — not a schema change.
 *
 * Definitions, since "markup" and "margin" are routinely confused:
 *   markup  = price − cost, usually quoted as a percentage OF COST
 *   margin  = price − cost, usually quoted as a percentage OF PRICE
 * A 25% markup is a 20% margin. Both are shown to staff; buyers see neither.
 */
export interface PricingStrategy {
  method: PricingMethod;
  /**
   * MANUAL: the price itself. MARKUP_PERCENT / MARGIN_PERCENT: a percentage.
   * FIXED_MARKUP: an amount added to the cost (negative = sell below cost).
   */
  value: number;
}

/** A margin of 100% or more has no finite price; the database refuses it too. */
const MAX_MARGIN_PERCENT = 100;

export function sellPrice(
  cost: number | null,
  strategy: PricingStrategy,
): number {
  const { method, value } = strategy;
  if (!Number.isFinite(value)) {
    throw new BadRequestException('The pricing value must be a number');
  }

  if (method === PricingMethod.MANUAL) {
    return ensureSellable(round2(value));
  }

  // Every derived method needs the cost it is derived from.
  if (cost === null || !Number.isFinite(cost) || cost < 0) {
    throw new BadRequestException(
      'A cost is needed to price by markup or margin. Choose a supplier offer, or set the price manually.',
    );
  }

  switch (method) {
    case PricingMethod.MARKUP_PERCENT:
      return ensureSellable(round2(cost * (1 + value / 100)));
    case PricingMethod.MARGIN_PERCENT:
      if (value >= MAX_MARGIN_PERCENT) {
        throw new BadRequestException('A margin must be below 100%');
      }
      return ensureSellable(round2(cost / (1 - value / 100)));
    case PricingMethod.FIXED_MARKUP:
      return ensureSellable(round2(cost + value));
  }
}

function ensureSellable(price: number): number {
  if (price < 0) {
    throw new BadRequestException('That pricing gives a negative price');
  }
  return price;
}

export interface MarginFigures {
  /** price − cost, per unit. */
  markup: number;
  /** markup as a percentage of cost; null when the cost is zero. */
  markupPercent: number | null;
  /** markup as a percentage of price; null when the price is zero. */
  marginPercent: number | null;
}

/** What Propanet makes on a unit sold at `price` and bought at `cost`. Staff only. */
export function marginFigures(price: number, cost: number): MarginFigures {
  const markup = round2(price - cost);
  return {
    markup,
    markupPercent: cost > 0 ? round2((markup / cost) * 100) : null,
    marginPercent: price > 0 ? round2((markup / price) * 100) : null,
  };
}
