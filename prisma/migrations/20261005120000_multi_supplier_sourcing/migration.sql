-- Multi-supplier sourcing: one catalogue product, many offers, a quantity allocated
-- across the cheapest offers first. See docs/commercial-model.md ("Sourcing").
--
-- What this adds:
--   1. catalog_offer_prices — Propanet's STORED selling price per supplier offer.
--      A buyer's quantity is priced share by share at these prices.
--   2. order_line_allocations — Propanet's sourcing plan for each order line: which
--      supplier/offer supplies how many units, at what planned and verified cost,
--      and which purchase-order line it became. Platform-only.
--   3. order_price_revisions (+ lines) — Propanet's proposed change to a placed
--      order's price, which the BUYER accepts or rejects. Buyer-owned.
--   4. order_lines.price_breakdown — how a line's total was made up when its quantity
--      spanned several prices. Propanet's prices only.
--   5. One order may now have several active purchase orders (one per supplier
--      share), so the one-active-purchase-order-per-order index is dropped.
--
-- What it does to existing data — nothing a buyer or supplier can see changes:
--   * Every offer mapped to a catalogue product gets a stored price EQUAL TO THE
--     PRODUCT'S CURRENT PRICE (priced_by 'migration'), so every quantity costs what it
--     cost before. Staff reprice to give offers different prices.
--   * Existing orders get no allocations. Orders already routed are shown from their
--     purchase orders, as before; an order still awaiting routing is planned by staff
--     ("Plan sourcing") before it can be routed. Order prices are never touched.
--
-- Runs in one transaction. The backfill is one INSERT … SELECT over mapped offers.

-- CreateEnum
CREATE TYPE "AllocationStatus" AS ENUM ('PLANNED', 'VERIFIED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "AllocationOrigin" AS ENUM ('CHECKOUT', 'QUOTE', 'STAFF');

-- CreateEnum
CREATE TYPE "PriceRevisionStatus" AS ENUM ('PROPOSED', 'ACCEPTED', 'REJECTED', 'WITHDRAWN');

-- AlterTable
ALTER TABLE "order_lines" ADD COLUMN     "price_breakdown" JSONB;

-- CreateTable
CREATE TABLE "catalog_offer_prices" (
    "offer_id" TEXT NOT NULL,
    "catalog_product_id" TEXT NOT NULL,
    "price" DOUBLE PRECISION NOT NULL,
    "cost_basis" DOUBLE PRECISION,
    "priced_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "priced_by" TEXT NOT NULL,

    CONSTRAINT "catalog_offer_prices_pkey" PRIMARY KEY ("offer_id")
);

-- CreateTable
CREATE TABLE "order_line_allocations" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "order_line_id" TEXT NOT NULL,
    "supplier_business_id" TEXT NOT NULL,
    "offer_id" TEXT,
    "quantity" INTEGER NOT NULL,
    "planned_unit_cost" DOUBLE PRECISION,
    "planned_unit_price" DOUBLE PRECISION,
    "origin" "AllocationOrigin" NOT NULL,
    "status" "AllocationStatus" NOT NULL DEFAULT 'PLANNED',
    "verified_unit_cost" DOUBLE PRECISION,
    "verified_at" TIMESTAMP(3),
    "verified_by" TEXT,
    "verification_note" TEXT,
    "purchase_order_line_id" TEXT,
    "created_by" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "superseded_at" TIMESTAMP(3),
    "superseded_reason" TEXT,

    CONSTRAINT "order_line_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_price_revisions" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "status" "PriceRevisionStatus" NOT NULL DEFAULT 'PROPOSED',
    "reason" TEXT NOT NULL,
    "previous_subtotal" DOUBLE PRECISION NOT NULL,
    "previous_tax_total" DOUBLE PRECISION NOT NULL,
    "previous_total" DOUBLE PRECISION NOT NULL,
    "subtotal" DOUBLE PRECISION NOT NULL,
    "tax_total" DOUBLE PRECISION NOT NULL,
    "total" DOUBLE PRECISION NOT NULL,
    "proposed_by" TEXT NOT NULL,
    "proposed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMP(3),
    "decided_by" TEXT,

    CONSTRAINT "order_price_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_price_revision_lines" (
    "id" TEXT NOT NULL,
    "revision_id" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "order_line_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "previous_unit_price" DOUBLE PRECISION NOT NULL,
    "previous_line_total" DOUBLE PRECISION NOT NULL,
    "previous_price_breakdown" JSONB,
    "unit_price" DOUBLE PRECISION NOT NULL,
    "line_total" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "order_price_revision_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "catalog_offer_prices_catalog_product_id_idx" ON "catalog_offer_prices"("catalog_product_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_line_allocations_purchase_order_line_id_key" ON "order_line_allocations"("purchase_order_line_id");

-- CreateIndex
CREATE INDEX "order_line_allocations_order_id_order_line_id_idx" ON "order_line_allocations"("order_id", "order_line_id");

-- CreateIndex
CREATE INDEX "order_line_allocations_order_line_id_idx" ON "order_line_allocations"("order_line_id");

-- CreateIndex
CREATE INDEX "order_line_allocations_offer_id_idx" ON "order_line_allocations"("offer_id");

-- CreateIndex
CREATE INDEX "order_price_revisions_order_id_proposed_at_idx" ON "order_price_revisions"("order_id", "proposed_at" DESC);

-- CreateIndex
CREATE INDEX "order_price_revisions_buyer_business_id_status_idx" ON "order_price_revisions"("buyer_business_id", "status");

-- CreateIndex
CREATE INDEX "order_price_revision_lines_revision_id_idx" ON "order_price_revision_lines"("revision_id");

-- CreateIndex
CREATE INDEX "order_price_revision_lines_order_line_id_idx" ON "order_price_revision_lines"("order_line_id");

-- AddForeignKey
ALTER TABLE "catalog_offer_prices" ADD CONSTRAINT "catalog_offer_prices_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "catalog_offer_prices" ADD CONSTRAINT "catalog_offer_prices_catalog_product_id_fkey" FOREIGN KEY ("catalog_product_id") REFERENCES "catalog_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_line_allocations" ADD CONSTRAINT "order_line_allocations_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_line_allocations" ADD CONSTRAINT "order_line_allocations_order_line_id_fkey" FOREIGN KEY ("order_line_id") REFERENCES "order_lines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_line_allocations" ADD CONSTRAINT "order_line_allocations_supplier_business_id_fkey" FOREIGN KEY ("supplier_business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_line_allocations" ADD CONSTRAINT "order_line_allocations_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_line_allocations" ADD CONSTRAINT "order_line_allocations_purchase_order_line_id_fkey" FOREIGN KEY ("purchase_order_line_id") REFERENCES "purchase_order_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_price_revisions" ADD CONSTRAINT "order_price_revisions_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_price_revisions" ADD CONSTRAINT "order_price_revisions_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_price_revision_lines" ADD CONSTRAINT "order_price_revision_lines_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "order_price_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_price_revision_lines" ADD CONSTRAINT "order_price_revision_lines_order_line_id_fkey" FOREIGN KEY ("order_line_id") REFERENCES "order_lines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Invariants (SQL only; the drift gate ignores CHECKs and partial indexes) ──
ALTER TABLE "catalog_offer_prices"
  ADD CONSTRAINT "catalog_offer_prices_price_non_negative" CHECK ("price" >= 0);
ALTER TABLE "order_line_allocations"
  ADD CONSTRAINT "order_line_allocations_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "order_line_allocations_costs_non_negative" CHECK (
    coalesce("planned_unit_cost", 0) >= 0 AND coalesce("verified_unit_cost", 0) >= 0
  ),
  -- A verified share carries the cost it was verified at, and who verified it.
  ADD CONSTRAINT "order_line_allocations_verified_complete" CHECK (
    "status" <> 'VERIFIED'
    OR ("verified_unit_cost" IS NOT NULL AND "verified_at" IS NOT NULL AND "verified_by" IS NOT NULL)
  );
ALTER TABLE "order_price_revision_lines"
  ADD CONSTRAINT "order_price_revision_lines_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "order_price_revision_lines_price_non_negative" CHECK ("unit_price" >= 0);

-- One proposal in front of the buyer per order at a time.
CREATE UNIQUE INDEX "order_price_revisions_one_proposed_per_order"
  ON "order_price_revisions"("order_id") WHERE "status" = 'PROPOSED';

-- An order is now fulfilled by one purchase order per supplier share. Routing runs
-- under the order's row lock and issues a purchase-order line only for a share that
-- has none, which is what the old index used to backstop.
DROP INDEX IF EXISTS "purchase_orders_one_active_per_order";

-- ── Row-level security (canonical copy: prisma/security/rls.sql) ─────────────

-- catalog_offer_prices: Propanet's price per offer. Platform-only.
ALTER TABLE "catalog_offer_prices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "catalog_offer_prices" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_manage ON "catalog_offer_prices";
CREATE POLICY platform_manage ON "catalog_offer_prices"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- order_line_allocations: which supplier supplies which share, at what cost.
-- Platform-only: no tenant policy, so neither the buyer nor any supplier reads it.
ALTER TABLE "order_line_allocations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_line_allocations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_manage ON "order_line_allocations";
CREATE POLICY platform_manage ON "order_line_allocations"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- order_price_revisions / _lines: the buyer reads its own; only Propanet writes
-- (proposing, and applying the buyer's decision inside the buyer's transaction).
ALTER TABLE "order_price_revisions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_price_revisions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS buyer_read ON "order_price_revisions";
CREATE POLICY buyer_read ON "order_price_revisions"
  FOR SELECT
  USING ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "order_price_revisions";
CREATE POLICY platform_manage ON "order_price_revisions"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "order_price_revision_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_price_revision_lines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS buyer_read ON "order_price_revision_lines";
CREATE POLICY buyer_read ON "order_price_revision_lines"
  FOR SELECT
  USING ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "order_price_revision_lines";
CREATE POLICY platform_manage ON "order_price_revision_lines"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── Backfill: every mapped offer sells at its product's current price ─────────
-- No buyer sees a price change: every share of any quantity is priced as before.
INSERT INTO "catalog_offer_prices" ("offer_id", "catalog_product_id", "price", "cost_basis", "priced_by")
SELECT p."id", p."catalog_product_id", c."price", p."price", 'migration'
FROM "products" p
JOIN "catalog_products" c ON c."id" = p."catalog_product_id";
