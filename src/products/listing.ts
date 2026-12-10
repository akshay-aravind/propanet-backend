import { BusinessStatus, ProductStatus } from '@prisma/client';

/**
 * The offer listing invariant, in one place.
 *
 * `Product.listed` says whether Propanet may source from a supplier's offer: it is
 * what routing, catalogue availability and staff sourcing read. That makes it a
 * denormalisation, and a denormalisation is only as trustworthy as the number of
 * places that compute it. This is that place — every write that could change an
 * offer's eligibility calls `isListed`, and nothing assigns `listed` by hand.
 *
 * Four inputs, two owners:
 *   - `status` and `validUntil` are the SUPPLIER's: it offers a product (PUBLISHED),
 *     optionally until a date.
 *   - the business's status/canSell, and a block on this one offer, are the
 *     PLATFORM's verdict. Only staff set those.
 *
 * An offer is live when all agree. Because the supplier's intent is stored separately
 * from the computed flag, suspending a supplier takes its offers out of sourcing
 * without erasing what it had offered — reinstating restores exactly that. A lapsed
 * offer is taken out by the scheduler's sweep (SweepsService) at its validUntil.
 */
export function isListed(input: {
  status: ProductStatus;
  businessStatus: BusinessStatus;
  businessCanSell: boolean;
  validUntil?: Date | null;
  /** Propanet blocked this offer (products.blocked_at). */
  blocked?: boolean;
  now?: Date;
}): boolean {
  const now = input.now ?? new Date();
  return (
    !input.blocked &&
    input.status === ProductStatus.PUBLISHED &&
    input.businessStatus === BusinessStatus.ACTIVE &&
    input.businessCanSell &&
    (input.validUntil == null || input.validUntil.getTime() > now.getTime())
  );
}
