-- Fixed-price shop orders, and suppliers selling only what Propanet assigns them.
--
-- 1. Orders. A basket now becomes an order at the price shown and goes straight to
--    its suppliers: checkout issues the purchase orders in the same transaction, and
--    a supplier declining is re-sourced automatically (allocation origin SYSTEM).
--    Staff no longer verify prices before routing, and Propanet no longer proposes
--    price changes to buyers: any change still waiting on a buyer is withdrawn here,
--    so the order stays at the price it was placed at. Decided ones stay as history.
--    Orders already in routing are not touched: staff send them from the order desk
--    ("Send purchase orders"), which no longer needs a verification step.
--
-- 2. Products. A supplier no longer creates offers. It asks (product_requests), and
--    Propanet either adds it to a catalogue product that already exists or creates a
--    new one; approval creates the supplier's offer. Every offer that does not yet
--    supply a catalogue product becomes a pending request here, linked to that offer,
--    so staff review it in the same queue. The offers themselves are not changed.
--
-- Safe to re-run: the enum value is added only if missing, the table and policies are
-- created only if absent, and the data steps only match rows not yet migrated.

-- ── 1. Orders ────────────────────────────────────────────────────────────────
ALTER TYPE "AllocationOrigin" ADD VALUE IF NOT EXISTS 'SYSTEM';

UPDATE "order_price_revisions"
SET "status" = 'WITHDRAWN',
    "decided_at" = CURRENT_TIMESTAMP,
    "decided_by" = 'migration'
WHERE "status" = 'PROPOSED';

-- ── 2. Product requests ──────────────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE "ProductRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "product_requests" (
    "id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "requested_by" TEXT,
    "name" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "description" TEXT,
    "unit" TEXT NOT NULL DEFAULT 'unit',
    "price" DOUBLE PRECISION NOT NULL,
    "stock" INTEGER NOT NULL DEFAULT 0,
    "min_order_quantity" INTEGER NOT NULL DEFAULT 1,
    "lead_time_days" INTEGER,
    "note" TEXT,
    "status" "ProductRequestStatus" NOT NULL DEFAULT 'PENDING',
    "offer_id" TEXT,
    "catalog_product_id" TEXT,
    "decision_note" TEXT,
    "decided_by" TEXT,
    "decided_at" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "product_requests_business_id_createdAt_idx" ON "product_requests"("business_id", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "product_requests_status_createdAt_idx" ON "product_requests"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "product_requests_offer_id_idx" ON "product_requests"("offer_id");
CREATE INDEX IF NOT EXISTS "product_requests_catalog_product_id_idx" ON "product_requests"("catalog_product_id");

DO $$ BEGIN
  ALTER TABLE "product_requests" ADD CONSTRAINT "product_requests_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "product_requests" ADD CONSTRAINT "product_requests_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "product_requests" ADD CONSTRAINT "product_requests_catalog_product_id_fkey" FOREIGN KEY ("catalog_product_id") REFERENCES "catalog_products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- RLS — canonical copy in prisma/security/rls.sql.

-- ── product_requests ────────────────────────────────────────────────────────
-- A supplier's request to supply a product. Supplier-owned: the supplier reads its
-- own, raises new ones and withdraws pending ones (ProductRequestsService writes only
-- those columns); Propanet reads every one and records the decision. The decision's
-- catalogue product is on the row but never serialized to the supplier.
ALTER TABLE "product_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "product_requests" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_all ON "product_requests";
CREATE POLICY owner_all ON "product_requests"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "product_requests";
CREATE POLICY platform_manage ON "product_requests"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

DROP POLICY IF EXISTS platform_assign ON "products";
CREATE POLICY platform_assign ON "products"
  FOR INSERT
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- Offers that supply nothing yet become requests for staff to review. The id is
-- derived from the offer, so a re-run inserts nothing twice.
INSERT INTO "product_requests" (
  "id", "business_id", "requested_by", "name", "sku", "category", "description",
  "unit", "price", "stock", "min_order_quantity", "lead_time_days", "note",
  "status", "offer_id", "createdAt", "updatedAt"
)
SELECT
  'mig_' || p."id", p."business_id", NULL, p."name", p."sku", p."category",
  p."description", p."unit", p."price", p."stock", p."min_order_quantity",
  p."lead_time_days", 'Carried over from an offer made before product requests.',
  'PENDING', p."id", p."createdAt", CURRENT_TIMESTAMP
FROM "products" p
WHERE p."catalog_product_id" IS NULL
  AND p."status" <> 'ARCHIVED'
ON CONFLICT ("id") DO NOTHING;
