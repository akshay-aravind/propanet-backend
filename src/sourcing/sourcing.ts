import { Prisma } from '@prisma/client';

/**
 * Propanet's sourcing primitives: which supplier offers can supply a catalogue
 * product, and how much of it is available. How a quantity is split across those
 * offers is allocation.ts; pricing it for a buyer is quantity-pricing.ts.
 *
 * Every function here reads or writes supplier offers and Propanet's sourcing
 * records, so it must run on the platform plane — withPlatform(), runAsSystem(), or a
 * systemStep() inside a tenant's transaction. A tenant context would simply see no
 * rows (the offers are not theirs, and sourcing has no tenant policy at all).
 */

/** An offer as sourcing needs it. Staff-plane shape: it names the supplier. */
export const OFFER_FIELDS = {
  id: true,
  businessId: true,
  catalogProductId: true,
  name: true,
  sku: true,
  unit: true,
  price: true,
  currency: true,
  stock: true,
  minOrderQuantity: true,
  leadTimeDays: true,
  validUntil: true,
  listed: true,
  status: true,
} satisfies Prisma.ProductSelect;

export type Offer = Prisma.ProductGetPayload<{ select: typeof OFFER_FIELDS }>;

/** Offers Propanet may source from right now: listed and not lapsed. */
export function eligibleOfferWhere(
  now: Date = new Date(),
): Prisma.ProductWhereInput {
  return {
    listed: true,
    OR: [{ validUntil: null }, { validUntil: { gt: now } }],
  };
}

/** Largest value an int4 stock column can hold. */
const MAX_INT = 2_147_483_647;

/**
 * Recompute each catalogue product's `stock`: the combined stock of the listed
 * offers supplying it. Called after anything that can change that sum — a supplier
 * editing, offering or withdrawing an offer; stock committed or released by a
 * purchase order; Propanet mapping an offer; a supplier's standing changing.
 *
 * The catalogue rows are locked (in id order) BEFORE the sum is read. Two
 * transactions changing different offers of one product would otherwise each sum
 * without the other's uncommitted change and the later commit would write a stale
 * total. After the lock, the UPDATE is a new statement with a fresh snapshot, so it
 * sees whatever the previous holder committed.
 *
 * Lock order across the system is offers first (the caller's own writes), then
 * catalogue products (here) — every path follows it, so none can deadlock another.
 */
export async function refreshAvailability(
  tx: Prisma.TransactionClient,
  catalogProductIds: readonly (string | null | undefined)[],
): Promise<void> {
  const ids = [
    ...new Set(catalogProductIds.filter((id): id is string => Boolean(id))),
  ].sort();
  if (ids.length === 0) return;

  await tx.$queryRaw`
    SELECT "id" FROM "catalog_products"
    WHERE "id" = ANY(${ids}::text[])
    ORDER BY "id"
    FOR UPDATE
  `;
  // The listed price follows the offer sourced first — the cheapest eligible offer
  // with stock, preferred on a tie, then by id (allocation.ts's order) — at the price
  // Propanet STORED for it. When that offer sells out or lapses, the next one's
  // stored price becomes the price of the first unit. With nothing priced and
  // available, the price stays where it is.
  await tx.$executeRaw`
    UPDATE "catalog_products" c
    SET "stock" = LEAST(
      COALESCE((
        SELECT sum(p."stock") FROM "products" p
        WHERE p."catalog_product_id" = c."id" AND p."listed" = true
      ), 0),
      ${MAX_INT}
    )::int,
    "price" = COALESCE((
      SELECT op."price"
      FROM "products" p
      JOIN "catalog_offer_prices" op ON op."offer_id" = p."id"
      LEFT JOIN "catalog_product_sourcing" s ON s."catalog_product_id" = c."id"
      WHERE p."catalog_product_id" = c."id"
        AND p."listed" = true
        AND (p."valid_until" IS NULL OR p."valid_until" > now())
        AND p."stock" > 0
        AND op."price" > 0
      ORDER BY round(p."price"::numeric, 2),
               (p."id" = s."preferred_offer_id") IS TRUE DESC,
               p."id"
      LIMIT 1
    ), c."price")
    WHERE c."id" = ANY(${ids}::text[])
  `;
}

/** refreshAvailability for every catalogue product one supplier's offers supply. */
export async function refreshAvailabilityForBusiness(
  tx: Prisma.TransactionClient,
  supplierBusinessId: string,
): Promise<void> {
  const groups = await tx.product.groupBy({
    by: ['catalogProductId'],
    where: { businessId: supplierBusinessId, catalogProductId: { not: null } },
  });
  await refreshAvailability(
    tx,
    groups.map((g) => g.catalogProductId),
  );
}
