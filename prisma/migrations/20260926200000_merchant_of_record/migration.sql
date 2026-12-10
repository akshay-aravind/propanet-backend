-- Propanet — the merchant-of-record commercial model (2026-09-26).
--
-- Until now "Propanet is the merchant of record" meant only that identities were
-- hidden: the buyer read the supplier's own product rows and paid the supplier's own
-- price, and the supplier read the buyer's order and invoice. This migration makes
-- the two relationships separate in the data:
--
--   Supplier ─ offer (products) ─ quotation ─ purchase order ─ payable ─ payment
--   Buyer    ─ catalogue product ─ quote ─ order ─ invoice ─ payment
--
-- with Propanet's own tables in between (catalog_product_sourcing,
-- buyer_quote_sources) that no tenant can read. See docs/commercial-model.md.
--
-- What it does, in order:
--   1. New enums, reference sequences and tables.
--   2. Backfills Propanet's catalogue: one catalogue product per currently LISTED
--      supplier product, at that product's current price, so no buyer-facing price
--      changes on migration day. Propanet can merge and reprice afterwards. Supplier
--      image URLs are NOT copied (they were the tracking channel in
--      docs/architecture-review.md §4); descriptions and names are.
--   3. Repoints the buyer's basket, saved list, request lines and order lines at the
--      catalogue. Basket and list rows whose product was not listed are dropped —
--      they could not be bought anyway.
--   4. Issues a purchase order for every order already routed to a supplier, at the
--      order's own price (before this migration buy and sell were one price), with
--      the supplier's private fulfilment notes moved onto it. Placed-but-unrouted
--      orders get none: Propanet routes them from the queue as usual. No payables
--      are created for past deliveries — how they were settled is not recorded
--      anywhere, and inventing open liabilities would be worse than none.
--   5. Records existing invoice payments as one ledger entry each, so
--      amount_paid = sum(payments) holds from the start.
--   6. Drops every supplier column from the buyer's documents (orders, order_lines,
--      order_events, invoices) and the order_fulfillments table, now that the
--      purchase orders carry that data. The RLS policies that read those columns are
--      replaced first.
--   7. Financial foreign keys become RESTRICT (a business with orders or invoices can
--      no longer be deleted by a stray DELETE), plus CHECKs and partial unique
--      indexes for the invariants the services rely on.
--
-- Cost at scale (propanet_test: 1M products, 1M orders, 3M order lines) is measured
-- in docs/commercial-model.md.
--
-- One explicit transaction (BEGIN … COMMIT below). Prisma Migrate does NOT wrap a
-- migration file in one: a first run of this file against the 1M-row copy failed
-- late and left its early tables behind. With the explicit transaction a failure
-- leaves the database exactly as it was, and only the _prisma_migrations row needs
-- `prisma migrate resolve --rolled-back 20260926200000_merchant_of_record`.
--
-- Rollback: forward-only. The dropped columns are reconstructible from the new
-- tables (orders.supplier_business_id = the active purchase order's business_id;
-- order_lines.product_id = its purchase order line's product_id), but restoring the
-- pre-migration backup is the supported way back. Take one before deploying.
--
-- Pre-flight: the partial unique index on live invoices refuses to build if an order
-- somehow has two non-void invoices. Find them with:
--   SELECT order_id FROM invoices WHERE status <> 'VOID' GROUP BY 1 HAVING count(*) > 1;

BEGIN;

-- ── 1. Enums, sequences, new tables ──────────────────────────────────────────

CREATE TYPE "CatalogProductStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED');
CREATE TYPE "PricingMethod" AS ENUM ('MANUAL', 'MARKUP_PERCENT', 'MARGIN_PERCENT', 'FIXED_MARKUP');
CREATE TYPE "BuyerQuoteStatus" AS ENUM ('DRAFT', 'SENT', 'ACCEPTED', 'REJECTED', 'WITHDRAWN', 'SUPERSEDED', 'EXPIRED');
CREATE TYPE "PurchaseOrderStatus" AS ENUM ('ISSUED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'DECLINED', 'CANCELLED');
CREATE TYPE "PayableStatus" AS ENUM ('OPEN', 'PAID', 'VOID');
CREATE TYPE "WorkStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED');

-- Human references. No explicit GRANT: roles.sql sets ALTER DEFAULT PRIVILEGES for
-- sequences, so propanet_app can call nextval on these.
CREATE SEQUENCE IF NOT EXISTS "catalog_sku_seq" START 1;
CREATE SEQUENCE IF NOT EXISTS "buyer_quote_reference_seq" START 1;
CREATE SEQUENCE IF NOT EXISTS "purchase_order_reference_seq" START 1;
CREATE SEQUENCE IF NOT EXISTS "payable_reference_seq" START 1;

CREATE TABLE "catalog_products" (
    "id" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "description" TEXT,
    "unit" TEXT NOT NULL DEFAULT 'unit',
    "images" TEXT[],
    "status" "CatalogProductStatus" NOT NULL DEFAULT 'DRAFT',
    "listed" BOOLEAN NOT NULL DEFAULT false,
    "price" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "stock" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "catalog_products_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "catalog_product_sourcing" (
    "catalog_product_id" TEXT NOT NULL,
    "preferred_offer_id" TEXT,
    "pricing_method" "PricingMethod" NOT NULL DEFAULT 'MANUAL',
    "pricing_value" DOUBLE PRECISION NOT NULL,
    "cost_basis" DOUBLE PRECISION,
    "priced_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "priced_by" TEXT NOT NULL,

    CONSTRAINT "catalog_product_sourcing_pkey" PRIMARY KEY ("catalog_product_id")
);

CREATE TABLE "buyer_quotes" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "rfq_id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "status" "BuyerQuoteStatus" NOT NULL DEFAULT 'DRAFT',
    "currency" TEXT NOT NULL DEFAULT 'AED',
    "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "tax_rate" DOUBLE PRECISION NOT NULL,
    "taxTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "valid_until" TIMESTAMP(3),
    "notes" TEXT,
    "supersedes_id" TEXT,
    "sent_at" TIMESTAMP(3),
    "decided_at" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "buyer_quotes_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "buyer_quote_lines" (
    "id" TEXT NOT NULL,
    "buyer_quote_id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "rfq_line_id" TEXT,
    "catalog_product_id" TEXT,
    "description" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'unit',
    "unit_price" DOUBLE PRECISION NOT NULL,
    "line_total" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "buyer_quote_lines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "buyer_quote_sources" (
    "buyer_quote_id" TEXT NOT NULL,
    "quotation_id" TEXT NOT NULL,
    "quotation_revision" INTEGER NOT NULL,
    "supplier_business_id" TEXT NOT NULL,
    "pricing_method" "PricingMethod" NOT NULL,
    "pricing_value" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "buyer_quote_sources_pkey" PRIMARY KEY ("buyer_quote_id")
);

CREATE TABLE "buyer_quote_line_sources" (
    "buyer_quote_line_id" TEXT NOT NULL,
    "buyer_quote_id" TEXT NOT NULL,
    "quotation_line_id" TEXT,
    "unit_cost" DOUBLE PRECISION NOT NULL,
    "pricing_method" "PricingMethod" NOT NULL,
    "pricing_value" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "buyer_quote_line_sources_pkey" PRIMARY KEY ("buyer_quote_line_id")
);

CREATE TABLE "invoice_payments" (
    "id" TEXT NOT NULL,
    "invoice_id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "reference" TEXT NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL,
    "recorded_by" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoice_payments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_orders" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "status" "PurchaseOrderStatus" NOT NULL DEFAULT 'ISSUED',
    "currency" TEXT NOT NULL DEFAULT 'AED',
    "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "tax_rate" DOUBLE PRECISION,
    "taxTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "shipping_address" JSONB,
    "delivery_instructions" TEXT,
    "picking_note" TEXT,
    "carrier" TEXT,
    "tracking_ref" TEXT,
    "issued_by" TEXT NOT NULL,
    "issued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMP(3),
    "packed_at" TIMESTAMP(3),
    "dispatched_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "declined_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "close_reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "purchase_orders_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_order_lines" (
    "id" TEXT NOT NULL,
    "purchase_order_id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "order_line_id" TEXT NOT NULL,
    "product_id" TEXT,
    "name" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'unit',
    "quantity" INTEGER NOT NULL,
    "unit_cost" DOUBLE PRECISION NOT NULL,
    "line_total" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "purchase_order_lines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_order_events" (
    "id" TEXT NOT NULL,
    "purchase_order_id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "status" "PurchaseOrderStatus" NOT NULL,
    "note" TEXT,
    "actor_type" "ActorType" NOT NULL,
    "actor_id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_order_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "supplier_payables" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "purchase_order_id" TEXT NOT NULL,
    "status" "PayableStatus" NOT NULL DEFAULT 'OPEN',
    "currency" TEXT NOT NULL DEFAULT 'AED',
    "amount" DOUBLE PRECISION NOT NULL,
    "amount_paid" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "supplier_invoice_ref" TEXT,
    "due_date" TIMESTAMP(3),
    "paid_at" TIMESTAMP(3),
    "voided_at" TIMESTAMP(3),
    "void_reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "supplier_payables_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "supplier_payments" (
    "id" TEXT NOT NULL,
    "payable_id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "reference" TEXT NOT NULL,
    "paid_at" TIMESTAMP(3) NOT NULL,
    "recorded_by" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_payments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "pending_work" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "dedupe_key" TEXT,
    "status" "WorkStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 8,
    "run_after" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_until" TIMESTAMP(3),
    "last_error" TEXT,
    "result" JSONB,
    "enqueued_by" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "pending_work_pkey" PRIMARY KEY ("id")
);

-- New columns on existing tables.
ALTER TABLE "products"
  ADD COLUMN "catalog_product_id" TEXT,
  ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'AED',
  ADD COLUMN "lead_time_days" INTEGER,
  ADD COLUMN "min_order_quantity" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "valid_until" TIMESTAMP(3);

ALTER TABLE "orders"
  ADD COLUMN "buyer_quote_id" TEXT,
  ADD COLUMN "delivery_instructions" TEXT,
  ADD COLUMN "tax_rate" DOUBLE PRECISION;

ALTER TABLE "order_lines" ADD COLUMN "catalog_product_id" TEXT;
ALTER TABLE "cart_items" ADD COLUMN "catalog_product_id" TEXT;
ALTER TABLE "procurement_list_items" ADD COLUMN "catalog_product_id" TEXT;
ALTER TABLE "rfq_lines" ADD COLUMN "catalog_product_id" TEXT;

ALTER TABLE "invoices"
  ADD COLUMN "tax_rate" DOUBLE PRECISION,
  ADD COLUMN "void_reason" TEXT,
  ADD COLUMN "voided_at" TIMESTAMP(3);

ALTER TABLE "quotations" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "support_access_grants"
  ADD COLUMN "approved_at" TIMESTAMP(3),
  ADD COLUMN "approved_by" TEXT;

-- The storefront sort indexes on products served buyers reading supplier rows. They
-- move to catalog_products; dropped first so the backfill below maintains fewer.
DROP INDEX IF EXISTS "products_listed_category_name_id_idx";
DROP INDEX IF EXISTS "products_listed_category_price_id_idx";
DROP INDEX IF EXISTS "products_listed_createdAt_idx";
DROP INDEX IF EXISTS "products_listed_name_id_idx";
DROP INDEX IF EXISTS "products_listed_price_id_idx";

-- ── 2. Propanet's catalogue, from what is listed today ───────────────────────

UPDATE "products"
SET "catalog_product_id" = 'cp' || replace(gen_random_uuid()::text, '-', '')
WHERE "listed" = true;

-- References are zero-padded to a minimum width, never truncated: Postgres' lpad()
-- CUTS a longer string down to the width, which turned PO-152990 into a duplicate of
-- PO-15299 on the first run at scale. greatest() keeps every digit, matching
-- padStart() in src/common/references.ts.
INSERT INTO "catalog_products"
  ("id", "sku", "name", "category", "description", "unit", "images", "status",
   "listed", "price", "stock", "createdAt", "updatedAt")
SELECT p."catalog_product_id",
       'PN-' || lpad(p.n::text, greatest(6, length(p.n::text)), '0'),
       p."name", p."category", p."description", p."unit", '{}'::text[], 'ACTIVE',
       true, p."price", p."stock", p."createdAt", CURRENT_TIMESTAMP
FROM (
  SELECT src.*, nextval('catalog_sku_seq') AS n
  FROM "products" src
  WHERE src."catalog_product_id" IS NOT NULL
) p;

-- Priced MANUAL at the supplier's price (cost basis = that price): exactly what
-- buyers were paying, recorded as Propanet's decision until it reprices.
INSERT INTO "catalog_product_sourcing"
  ("catalog_product_id", "preferred_offer_id", "pricing_method", "pricing_value",
   "cost_basis", "priced_at", "priced_by")
SELECT p."catalog_product_id", p."id", 'MANUAL', p."price", p."price",
       CURRENT_TIMESTAMP, 'migration'
FROM "products" p
WHERE p."catalog_product_id" IS NOT NULL;

-- ── 3. The buyer's references move to the catalogue ─────────────────────────

UPDATE "cart_items" c SET "catalog_product_id" = p."catalog_product_id"
FROM "products" p WHERE p."id" = c."product_id";
DELETE FROM "cart_items" WHERE "catalog_product_id" IS NULL;

UPDATE "procurement_list_items" l SET "catalog_product_id" = p."catalog_product_id"
FROM "products" p WHERE p."id" = l."product_id";
DELETE FROM "procurement_list_items" WHERE "catalog_product_id" IS NULL;

UPDATE "rfq_lines" r SET "catalog_product_id" = p."catalog_product_id"
FROM "products" p WHERE p."id" = r."product_id";

UPDATE "order_lines" ol SET "catalog_product_id" = p."catalog_product_id"
FROM "products" p
WHERE p."id" = ol."product_id" AND p."catalog_product_id" IS NOT NULL;

-- Delivery instructions were only ever the placing event's note.
UPDATE "orders" o SET "delivery_instructions" = e."note"
FROM (
  SELECT DISTINCT ON ("order_id") "order_id", "note"
  FROM "order_events"
  WHERE "status" = 'SUBMITTED'
  ORDER BY "order_id", "createdAt"
) e
WHERE e."order_id" = o."id"
  AND e."note" IS NOT NULL
  AND e."note" <> 'Order placed'
  AND e."note" NOT LIKE 'Raised from quotation %';

-- ── 4. Purchase orders for everything already routed ─────────────────────────

INSERT INTO "purchase_orders"
  ("id", "reference", "business_id", "order_id", "status", "currency", "subtotal",
   "taxTotal", "total", "shipping_address", "delivery_instructions", "picking_note",
   "carrier", "tracking_ref", "issued_by", "issued_at", "confirmed_at", "packed_at",
   "dispatched_at", "delivered_at", "cancelled_at", "close_reason", "createdAt",
   "updatedAt")
SELECT 'po' || replace(gen_random_uuid()::text, '-', ''),
       'PO-' || lpad(o.n::text, greatest(5, length(o.n::text)), '0'),
       o."supplier_business_id",
       o."id",
       (CASE o."status"
          WHEN 'ASSIGNED' THEN 'ISSUED'
          ELSE o."status"::text
        END)::"PurchaseOrderStatus",
       o."currency", o."subtotal", o."taxTotal", o."total",
       o."shipping_address", o."delivery_instructions",
       f."picking_note", f."carrier", f."tracking_ref",
       'migration',
       coalesce(o."assigned_at", o."placed_at", o."createdAt"),
       o."confirmed_at", f."packed_at", f."dispatched_at", o."delivered_at",
       o."cancelled_at", o."cancellation_reason",
       o."createdAt", CURRENT_TIMESTAMP
FROM (
  SELECT src.*, nextval('purchase_order_reference_seq') AS n
  FROM "orders" src
  WHERE src."supplier_business_id" IS NOT NULL
    AND (
      src."status" IN ('ASSIGNED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED')
      OR (src."status" = 'CANCELLED' AND src."assigned_at" IS NOT NULL)
    )
) o
LEFT JOIN "order_fulfillments" f
  ON f."order_id" = o."id" AND f."business_id" = o."supplier_business_id";

-- A re-routed order kept the first supplier's product ids on its lines; only a
-- product the purchase order's own supplier owns is carried onto its line, so stock
-- is never committed against a business that no longer holds the order.
INSERT INTO "purchase_order_lines"
  ("id", "purchase_order_id", "business_id", "order_line_id", "product_id", "name",
   "sku", "unit", "quantity", "unit_cost", "line_total")
SELECT 'pl' || replace(gen_random_uuid()::text, '-', ''),
       po."id", po."business_id", ol."id",
       CASE WHEN p."business_id" = po."business_id" THEN ol."product_id" END,
       ol."name", ol."sku", ol."unit", ol."quantity", ol."unit_price", ol."line_total"
FROM "purchase_orders" po
JOIN "order_lines" ol ON ol."order_id" = po."order_id"
LEFT JOIN "products" p ON p."id" = ol."product_id";

INSERT INTO "purchase_order_events"
  ("id", "purchase_order_id", "business_id", "status", "note", "actor_type",
   "actor_id", "createdAt")
SELECT 'pe' || replace(gen_random_uuid()::text, '-', ''),
       po."id", po."business_id", po."status",
       'Recorded from the order when purchase orders were introduced',
       'system', 'system', CURRENT_TIMESTAMP
FROM "purchase_orders" po;

-- ── 5. Existing payments become ledger entries ───────────────────────────────

INSERT INTO "invoice_payments"
  ("id", "invoice_id", "business_id", "amount", "reference", "received_at",
   "recorded_by", "createdAt")
SELECT 'ip' || replace(gen_random_uuid()::text, '-', ''),
       i."id", i."buyer_business_id", i."amount_paid",
       'LEGACY-' || i."number",
       coalesce(i."paid_at", i."updatedAt"),
       'migration', CURRENT_TIMESTAMP
FROM "invoices" i
WHERE i."amount_paid" > 0;

-- ── 6. Supplier columns leave the buyer's documents ──────────────────────────
-- Policies that read the columns go first (a column a policy depends on cannot be
-- dropped); their replacements are created in section 8.

DROP POLICY IF EXISTS party_isolation ON "orders";
DROP POLICY IF EXISTS party_isolation ON "order_lines";
DROP POLICY IF EXISTS party_select ON "order_events";
DROP POLICY IF EXISTS party_insert ON "order_events";
DROP POLICY IF EXISTS party_read ON "invoices";
DROP POLICY IF EXISTS marketplace_read ON "products";

ALTER TABLE "cart_items" DROP CONSTRAINT "cart_items_product_id_fkey";
ALTER TABLE "procurement_list_items" DROP CONSTRAINT "procurement_list_items_product_id_fkey";
ALTER TABLE "rfq_lines" DROP CONSTRAINT "rfq_lines_product_id_fkey";
ALTER TABLE "order_lines" DROP CONSTRAINT "order_lines_product_id_fkey";
ALTER TABLE "orders" DROP CONSTRAINT "orders_supplier_business_id_fkey";

DROP INDEX "cart_items_business_id_product_id_key";
DROP INDEX "procurement_list_items_business_id_product_id_key";
DROP INDEX "order_lines_product_id_idx";
DROP INDEX "orders_supplier_business_id_createdAt_idx";
DROP INDEX "orders_supplier_business_id_status_idx";
DROP INDEX "invoices_supplier_business_id_status_idx";

ALTER TABLE "cart_items" DROP COLUMN "product_id";
ALTER TABLE "cart_items" ALTER COLUMN "catalog_product_id" SET NOT NULL;
ALTER TABLE "procurement_list_items" DROP COLUMN "product_id";
ALTER TABLE "procurement_list_items" ALTER COLUMN "catalog_product_id" SET NOT NULL;
ALTER TABLE "rfq_lines" DROP COLUMN "product_id";
ALTER TABLE "order_lines" DROP COLUMN "product_id", DROP COLUMN "supplier_business_id";
ALTER TABLE "orders" DROP COLUMN "supplier_business_id";
ALTER TABLE "order_events" DROP COLUMN "supplier_business_id";
ALTER TABLE "invoices" DROP COLUMN "supplier_business_id";

DROP TABLE "order_fulfillments";

-- ── 7. Keys, indexes and constraints ─────────────────────────────────────────

-- Financial records RESTRICT their business, order and document parents.
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_buyer_business_id_fkey";
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_order_id_fkey";
ALTER TABLE "orders" DROP CONSTRAINT "orders_buyer_business_id_fkey";
ALTER TABLE "quotations" DROP CONSTRAINT "quotations_buyer_business_id_fkey";
ALTER TABLE "quotations" DROP CONSTRAINT "quotations_rfq_id_fkey";
ALTER TABLE "quotations" DROP CONSTRAINT "quotations_supplier_business_id_fkey";
ALTER TABLE "rfqs" DROP CONSTRAINT "rfqs_buyer_business_id_fkey";

CREATE UNIQUE INDEX "catalog_products_sku_key" ON "catalog_products"("sku");
CREATE INDEX "catalog_products_listed_createdAt_idx" ON "catalog_products"("listed", "createdAt" DESC);
CREATE INDEX "catalog_products_listed_category_createdAt_idx" ON "catalog_products"("listed", "category", "createdAt" DESC);
CREATE INDEX "catalog_products_listed_price_id_idx" ON "catalog_products"("listed", "price", "id");
CREATE INDEX "catalog_products_listed_category_price_id_idx" ON "catalog_products"("listed", "category", "price", "id");
CREATE INDEX "catalog_products_listed_name_id_idx" ON "catalog_products"("listed", "name", "id");
CREATE INDEX "catalog_products_listed_category_name_id_idx" ON "catalog_products"("listed", "category", "name", "id");
CREATE INDEX "catalog_products_createdAt_idx" ON "catalog_products"("createdAt" DESC);
CREATE INDEX "catalog_product_sourcing_preferred_offer_id_idx" ON "catalog_product_sourcing"("preferred_offer_id");
CREATE UNIQUE INDEX "buyer_quotes_reference_key" ON "buyer_quotes"("reference");
CREATE INDEX "buyer_quotes_business_id_createdAt_idx" ON "buyer_quotes"("business_id", "createdAt" DESC);
CREATE INDEX "buyer_quotes_status_createdAt_idx" ON "buyer_quotes"("status", "createdAt" DESC);
CREATE UNIQUE INDEX "buyer_quotes_rfq_id_revision_key" ON "buyer_quotes"("rfq_id", "revision");
CREATE INDEX "buyer_quote_lines_buyer_quote_id_idx" ON "buyer_quote_lines"("buyer_quote_id");
CREATE INDEX "buyer_quote_sources_quotation_id_idx" ON "buyer_quote_sources"("quotation_id");
CREATE INDEX "buyer_quote_line_sources_buyer_quote_id_idx" ON "buyer_quote_line_sources"("buyer_quote_id");
CREATE INDEX "invoice_payments_business_id_idx" ON "invoice_payments"("business_id");
CREATE UNIQUE INDEX "invoice_payments_invoice_id_reference_key" ON "invoice_payments"("invoice_id", "reference");
CREATE UNIQUE INDEX "purchase_orders_reference_key" ON "purchase_orders"("reference");
CREATE INDEX "purchase_orders_business_id_createdAt_idx" ON "purchase_orders"("business_id", "createdAt" DESC);
CREATE INDEX "purchase_orders_business_id_status_idx" ON "purchase_orders"("business_id", "status");
CREATE INDEX "purchase_orders_order_id_idx" ON "purchase_orders"("order_id");
CREATE INDEX "purchase_orders_createdAt_idx" ON "purchase_orders"("createdAt" DESC);
CREATE INDEX "purchase_orders_status_createdAt_idx" ON "purchase_orders"("status", "createdAt" DESC);
CREATE INDEX "purchase_order_lines_purchase_order_id_idx" ON "purchase_order_lines"("purchase_order_id");
CREATE INDEX "purchase_order_lines_product_id_idx" ON "purchase_order_lines"("product_id");
CREATE INDEX "purchase_order_lines_order_line_id_idx" ON "purchase_order_lines"("order_line_id");
CREATE INDEX "purchase_order_events_purchase_order_id_createdAt_idx" ON "purchase_order_events"("purchase_order_id", "createdAt");
CREATE UNIQUE INDEX "supplier_payables_reference_key" ON "supplier_payables"("reference");
CREATE UNIQUE INDEX "supplier_payables_purchase_order_id_key" ON "supplier_payables"("purchase_order_id");
CREATE INDEX "supplier_payables_business_id_createdAt_idx" ON "supplier_payables"("business_id", "createdAt" DESC);
CREATE INDEX "supplier_payables_status_createdAt_idx" ON "supplier_payables"("status", "createdAt" DESC);
CREATE INDEX "supplier_payables_createdAt_idx" ON "supplier_payables"("createdAt" DESC);
CREATE INDEX "supplier_payments_business_id_idx" ON "supplier_payments"("business_id");
CREATE UNIQUE INDEX "supplier_payments_payable_id_reference_key" ON "supplier_payments"("payable_id", "reference");
CREATE INDEX "pending_work_status_run_after_idx" ON "pending_work"("status", "run_after");
CREATE INDEX "pending_work_kind_createdAt_idx" ON "pending_work"("kind", "createdAt" DESC);
CREATE UNIQUE INDEX "cart_items_business_id_catalog_product_id_key" ON "cart_items"("business_id", "catalog_product_id");
CREATE UNIQUE INDEX "procurement_list_items_business_id_catalog_product_id_key" ON "procurement_list_items"("business_id", "catalog_product_id");
CREATE INDEX "invoices_buyer_business_id_createdAt_idx" ON "invoices"("buyer_business_id", "createdAt" DESC);
CREATE INDEX "invoices_createdAt_idx" ON "invoices"("createdAt" DESC);
CREATE INDEX "invoices_status_due_date_idx" ON "invoices"("status", "due_date");
CREATE INDEX "order_lines_catalog_product_id_idx" ON "order_lines"("catalog_product_id");
CREATE UNIQUE INDEX "orders_buyer_quote_id_key" ON "orders"("buyer_quote_id");
CREATE INDEX "orders_status_createdAt_idx" ON "orders"("status", "createdAt" DESC);
CREATE INDEX "products_catalog_product_id_idx" ON "products"("catalog_product_id");
CREATE INDEX "rfqs_createdAt_idx" ON "rfqs"("createdAt" DESC);
CREATE INDEX "rfqs_status_createdAt_idx" ON "rfqs"("status", "createdAt" DESC);

-- Invariants the services enforce with row locks and compare-and-set, backstopped
-- here so no code path can break them. Prisma cannot express partial indexes, so
-- these live in SQL only (the drift gate ignores them).
--   * One active purchase order per order: re-routing cancels before it issues.
CREATE UNIQUE INDEX "purchase_orders_one_active_per_order"
  ON "purchase_orders"("order_id") WHERE "status" NOT IN ('DECLINED', 'CANCELLED');
--   * One working draft and one sent quote per request at a time. Sending a new
--     revision supersedes the old one first.
CREATE UNIQUE INDEX "buyer_quotes_one_draft_per_rfq"
  ON "buyer_quotes"("rfq_id") WHERE "status" = 'DRAFT';
CREATE UNIQUE INDEX "buyer_quotes_one_sent_per_rfq"
  ON "buyer_quotes"("rfq_id") WHERE "status" = 'SENT';
--   * One live invoice per order (issuing already locks the order; this is the
--     backstop the architecture review asked for).
CREATE UNIQUE INDEX "invoices_one_live_per_order"
  ON "invoices"("order_id") WHERE "status" <> 'VOID';
--   * Enqueuing the same work twice while it is still to do is a no-op.
CREATE UNIQUE INDEX "pending_work_dedupe_key_open"
  ON "pending_work"("dedupe_key")
  WHERE "dedupe_key" IS NOT NULL AND "status" IN ('PENDING', 'RUNNING');

ALTER TABLE "products"
  ADD CONSTRAINT "products_min_order_quantity_positive" CHECK ("min_order_quantity" >= 1),
  ADD CONSTRAINT "products_lead_time_non_negative" CHECK ("lead_time_days" IS NULL OR "lead_time_days" >= 0);
ALTER TABLE "catalog_products"
  ADD CONSTRAINT "catalog_products_price_non_negative" CHECK ("price" >= 0),
  ADD CONSTRAINT "catalog_products_stock_non_negative" CHECK ("stock" >= 0);
ALTER TABLE "catalog_product_sourcing"
  ADD CONSTRAINT "catalog_product_sourcing_cost_non_negative" CHECK ("cost_basis" IS NULL OR "cost_basis" >= 0),
  -- A margin of 100% or more has no finite price.
  ADD CONSTRAINT "catalog_product_sourcing_margin_below_100" CHECK ("pricing_method" <> 'MARGIN_PERCENT' OR "pricing_value" < 100);
ALTER TABLE "buyer_quotes"
  ADD CONSTRAINT "buyer_quotes_amounts_non_negative" CHECK ("subtotal" >= 0 AND "taxTotal" >= 0 AND "total" >= 0),
  ADD CONSTRAINT "buyer_quotes_tax_rate_fraction" CHECK ("tax_rate" >= 0 AND "tax_rate" < 1),
  ADD CONSTRAINT "buyer_quotes_revision_positive" CHECK ("revision" >= 1);
ALTER TABLE "buyer_quote_lines"
  ADD CONSTRAINT "buyer_quote_lines_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "buyer_quote_lines_amounts_non_negative" CHECK ("unit_price" >= 0 AND "line_total" >= 0);
ALTER TABLE "buyer_quote_sources"
  ADD CONSTRAINT "buyer_quote_sources_margin_below_100" CHECK ("pricing_method" <> 'MARGIN_PERCENT' OR "pricing_value" < 100);
ALTER TABLE "buyer_quote_line_sources"
  ADD CONSTRAINT "buyer_quote_line_sources_cost_non_negative" CHECK ("unit_cost" >= 0);
ALTER TABLE "orders"
  ADD CONSTRAINT "orders_tax_rate_fraction" CHECK ("tax_rate" IS NULL OR ("tax_rate" >= 0 AND "tax_rate" < 1));
ALTER TABLE "invoices"
  ADD CONSTRAINT "invoices_tax_rate_fraction" CHECK ("tax_rate" IS NULL OR ("tax_rate" >= 0 AND "tax_rate" < 1));
ALTER TABLE "invoice_payments"
  ADD CONSTRAINT "invoice_payments_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "purchase_orders"
  ADD CONSTRAINT "purchase_orders_amounts_non_negative" CHECK ("subtotal" >= 0 AND "taxTotal" >= 0 AND "total" >= 0);
ALTER TABLE "purchase_order_lines"
  ADD CONSTRAINT "purchase_order_lines_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "purchase_order_lines_amounts_non_negative" CHECK ("unit_cost" >= 0 AND "line_total" >= 0);
ALTER TABLE "supplier_payables"
  ADD CONSTRAINT "supplier_payables_amount_non_negative" CHECK ("amount" >= 0),
  ADD CONSTRAINT "supplier_payables_amount_paid_bounds" CHECK ("amount_paid" >= 0 AND "amount_paid" <= "amount");
ALTER TABLE "supplier_payments"
  ADD CONSTRAINT "supplier_payments_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "pending_work"
  ADD CONSTRAINT "pending_work_attempts_bounds" CHECK ("attempts" >= 0 AND "max_attempts" >= 1);
-- Nobody approves their own write access to a customer's account.
ALTER TABLE "support_access_grants"
  ADD CONSTRAINT "support_access_grants_four_eyes" CHECK ("approved_by" IS NULL OR "approved_by" <> "employee_id");

ALTER TABLE "products" ADD CONSTRAINT "products_catalog_product_id_fkey" FOREIGN KEY ("catalog_product_id") REFERENCES "catalog_products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "catalog_product_sourcing" ADD CONSTRAINT "catalog_product_sourcing_catalog_product_id_fkey" FOREIGN KEY ("catalog_product_id") REFERENCES "catalog_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "catalog_product_sourcing" ADD CONSTRAINT "catalog_product_sourcing_preferred_offer_id_fkey" FOREIGN KEY ("preferred_offer_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "procurement_list_items" ADD CONSTRAINT "procurement_list_items_catalog_product_id_fkey" FOREIGN KEY ("catalog_product_id") REFERENCES "catalog_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_catalog_product_id_fkey" FOREIGN KEY ("catalog_product_id") REFERENCES "catalog_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "rfqs" ADD CONSTRAINT "rfqs_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "rfq_lines" ADD CONSTRAINT "rfq_lines_catalog_product_id_fkey" FOREIGN KEY ("catalog_product_id") REFERENCES "catalog_products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_rfq_id_fkey" FOREIGN KEY ("rfq_id") REFERENCES "rfqs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_supplier_business_id_fkey" FOREIGN KEY ("supplier_business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "buyer_quotes" ADD CONSTRAINT "buyer_quotes_rfq_id_fkey" FOREIGN KEY ("rfq_id") REFERENCES "rfqs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "buyer_quotes" ADD CONSTRAINT "buyer_quotes_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "buyer_quote_lines" ADD CONSTRAINT "buyer_quote_lines_buyer_quote_id_fkey" FOREIGN KEY ("buyer_quote_id") REFERENCES "buyer_quotes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "buyer_quote_lines" ADD CONSTRAINT "buyer_quote_lines_catalog_product_id_fkey" FOREIGN KEY ("catalog_product_id") REFERENCES "catalog_products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "buyer_quote_sources" ADD CONSTRAINT "buyer_quote_sources_buyer_quote_id_fkey" FOREIGN KEY ("buyer_quote_id") REFERENCES "buyer_quotes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "buyer_quote_sources" ADD CONSTRAINT "buyer_quote_sources_quotation_id_fkey" FOREIGN KEY ("quotation_id") REFERENCES "quotations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "buyer_quote_sources" ADD CONSTRAINT "buyer_quote_sources_supplier_business_id_fkey" FOREIGN KEY ("supplier_business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "buyer_quote_line_sources" ADD CONSTRAINT "buyer_quote_line_sources_buyer_quote_line_id_fkey" FOREIGN KEY ("buyer_quote_line_id") REFERENCES "buyer_quote_lines"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "orders" ADD CONSTRAINT "orders_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "orders" ADD CONSTRAINT "orders_buyer_quote_id_fkey" FOREIGN KEY ("buyer_quote_id") REFERENCES "buyer_quotes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_catalog_product_id_fkey" FOREIGN KEY ("catalog_product_id") REFERENCES "catalog_products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_purchase_order_id_fkey" FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_order_line_id_fkey" FOREIGN KEY ("order_line_id") REFERENCES "order_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "purchase_order_events" ADD CONSTRAINT "purchase_order_events_purchase_order_id_fkey" FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "supplier_payables" ADD CONSTRAINT "supplier_payables_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payables" ADD CONSTRAINT "supplier_payables_purchase_order_id_fkey" FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_payable_id_fkey" FOREIGN KEY ("payable_id") REFERENCES "supplier_payables"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 8. Row-level security ────────────────────────────────────────────────────
-- Copied from prisma/security/rls.sql (the canonical source), for every table this
-- migration creates or whose policy changed.

ALTER TABLE "products" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "products" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS marketplace_read ON "products";
DROP POLICY IF EXISTS platform_listing ON "products";
CREATE POLICY platform_listing ON "products"
  FOR UPDATE
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "catalog_products" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "catalog_products" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS customer_read ON "catalog_products";
CREATE POLICY customer_read ON "catalog_products"
  FOR SELECT
  USING (
    "listed" = true
    AND coalesce(current_setting('app.business_id', true), '') <> ''
  );
DROP POLICY IF EXISTS platform_manage ON "catalog_products";
CREATE POLICY platform_manage ON "catalog_products"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "catalog_product_sourcing" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "catalog_product_sourcing" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_manage ON "catalog_product_sourcing";
CREATE POLICY platform_manage ON "catalog_product_sourcing"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

DROP POLICY IF EXISTS system_mark_quoted ON "rfqs";
DROP POLICY IF EXISTS platform_bookkeeping ON "rfqs";
CREATE POLICY platform_bookkeeping ON "rfqs"
  FOR UPDATE
  USING (
    coalesce(current_setting('app.platform_actor', true), '') <> ''
    AND "status" IN ('OPEN', 'QUOTED')
  )
  WITH CHECK (
    coalesce(current_setting('app.platform_actor', true), '') <> ''
    AND "status" IN ('OPEN', 'QUOTED', 'EXPIRED')
  );

DROP POLICY IF EXISTS party_isolation ON "quotations";
DROP POLICY IF EXISTS supplier_isolation ON "quotations";
CREATE POLICY supplier_isolation ON "quotations"
  USING ("supplier_business_id" = current_setting('app.business_id', true))
  WITH CHECK ("supplier_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_decide ON "quotations";
CREATE POLICY platform_decide ON "quotations"
  FOR UPDATE
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

DROP POLICY IF EXISTS party_isolation ON "quotation_lines";
DROP POLICY IF EXISTS supplier_isolation ON "quotation_lines";
CREATE POLICY supplier_isolation ON "quotation_lines"
  USING ("supplier_business_id" = current_setting('app.business_id', true))
  WITH CHECK ("supplier_business_id" = current_setting('app.business_id', true));

ALTER TABLE "buyer_quotes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "buyer_quotes" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS buyer_read ON "buyer_quotes";
CREATE POLICY buyer_read ON "buyer_quotes"
  FOR SELECT
  USING (
    "business_id" = current_setting('app.business_id', true)
    AND "status" <> 'DRAFT'
  );
DROP POLICY IF EXISTS buyer_decide ON "buyer_quotes";
CREATE POLICY buyer_decide ON "buyer_quotes"
  FOR UPDATE
  USING (
    "business_id" = current_setting('app.business_id', true)
    AND "status" = 'SENT'
  )
  WITH CHECK (
    "business_id" = current_setting('app.business_id', true)
    AND "status" IN ('ACCEPTED', 'REJECTED')
  );
DROP POLICY IF EXISTS platform_manage ON "buyer_quotes";
CREATE POLICY platform_manage ON "buyer_quotes"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "buyer_quote_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "buyer_quote_lines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS buyer_read ON "buyer_quote_lines";
CREATE POLICY buyer_read ON "buyer_quote_lines"
  FOR SELECT
  USING (
    "business_id" = current_setting('app.business_id', true)
    AND EXISTS (
      SELECT 1 FROM "buyer_quotes" q
      WHERE q."id" = "buyer_quote_lines"."buyer_quote_id"
        AND q."status" <> 'DRAFT'
    )
  );
DROP POLICY IF EXISTS platform_manage ON "buyer_quote_lines";
CREATE POLICY platform_manage ON "buyer_quote_lines"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "buyer_quote_sources" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "buyer_quote_sources" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_manage ON "buyer_quote_sources";
CREATE POLICY platform_manage ON "buyer_quote_sources"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "buyer_quote_line_sources" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "buyer_quote_line_sources" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_manage ON "buyer_quote_line_sources";
CREATE POLICY platform_manage ON "buyer_quote_line_sources"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

DROP POLICY IF EXISTS buyer_read ON "orders";
CREATE POLICY buyer_read ON "orders"
  FOR SELECT
  USING ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS buyer_insert ON "orders";
CREATE POLICY buyer_insert ON "orders"
  FOR INSERT
  WITH CHECK ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS buyer_update ON "orders";
CREATE POLICY buyer_update ON "orders"
  FOR UPDATE
  USING ("buyer_business_id" = current_setting('app.business_id', true))
  WITH CHECK ("buyer_business_id" = current_setting('app.business_id', true));

DROP POLICY IF EXISTS buyer_read ON "order_lines";
CREATE POLICY buyer_read ON "order_lines"
  FOR SELECT
  USING ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS buyer_insert ON "order_lines";
CREATE POLICY buyer_insert ON "order_lines"
  FOR INSERT
  WITH CHECK ("buyer_business_id" = current_setting('app.business_id', true));

CREATE POLICY party_select ON "order_events"
  FOR SELECT
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );
CREATE POLICY party_insert ON "order_events"
  FOR INSERT
  WITH CHECK (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );

DROP POLICY IF EXISTS buyer_read ON "invoices";
CREATE POLICY buyer_read ON "invoices"
  FOR SELECT
  USING ("buyer_business_id" = current_setting('app.business_id', true));

ALTER TABLE "invoice_payments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "invoice_payments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS buyer_read ON "invoice_payments";
CREATE POLICY buyer_read ON "invoice_payments"
  FOR SELECT
  USING ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "invoice_payments";
CREATE POLICY platform_read ON "invoice_payments"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');
DROP POLICY IF EXISTS platform_insert ON "invoice_payments";
CREATE POLICY platform_insert ON "invoice_payments"
  FOR INSERT
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "purchase_orders" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "purchase_orders" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS supplier_read ON "purchase_orders";
CREATE POLICY supplier_read ON "purchase_orders"
  FOR SELECT
  USING ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS supplier_update ON "purchase_orders";
CREATE POLICY supplier_update ON "purchase_orders"
  FOR UPDATE
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "purchase_orders";
CREATE POLICY platform_manage ON "purchase_orders"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "purchase_order_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "purchase_order_lines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS supplier_read ON "purchase_order_lines";
CREATE POLICY supplier_read ON "purchase_order_lines"
  FOR SELECT
  USING ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "purchase_order_lines";
CREATE POLICY platform_manage ON "purchase_order_lines"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "purchase_order_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "purchase_order_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_select ON "purchase_order_events";
CREATE POLICY party_select ON "purchase_order_events"
  FOR SELECT
  USING (
    "business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );
DROP POLICY IF EXISTS party_insert ON "purchase_order_events";
CREATE POLICY party_insert ON "purchase_order_events"
  FOR INSERT
  WITH CHECK (
    "business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );

ALTER TABLE "supplier_payables" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "supplier_payables" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS supplier_read ON "supplier_payables";
CREATE POLICY supplier_read ON "supplier_payables"
  FOR SELECT
  USING ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "supplier_payables";
CREATE POLICY platform_manage ON "supplier_payables"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "supplier_payments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "supplier_payments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS supplier_read ON "supplier_payments";
CREATE POLICY supplier_read ON "supplier_payments"
  FOR SELECT
  USING ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "supplier_payments";
CREATE POLICY platform_read ON "supplier_payments"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');
DROP POLICY IF EXISTS platform_insert ON "supplier_payments";
CREATE POLICY platform_insert ON "supplier_payments"
  FOR INSERT
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

ALTER TABLE "pending_work" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pending_work" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_enqueue ON "pending_work";
CREATE POLICY tenant_enqueue ON "pending_work"
  FOR INSERT
  WITH CHECK (
    coalesce(current_setting('app.business_id', true), '') <> ''
    AND "enqueued_by" = current_setting('app.business_id', true)
  );
DROP POLICY IF EXISTS platform_manage ON "pending_work";
CREATE POLICY platform_manage ON "pending_work"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

COMMIT;
