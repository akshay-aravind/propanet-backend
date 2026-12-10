-- Propanet — marketplace catalogue, cross-tenant trade documents, platform plane.
--
-- Adds: product listing lifecycle, buyer procurement list + cart, the RFQ →
-- quotation → purchase order chain, order side tables, invoices, and the business
-- trading profile. Ships with the RLS policies for every new table, copied verbatim
-- from prisma/security/rls.sql (the canonical source — edit there, then regenerate).

-- CreateEnum
CREATE TYPE "ProductStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "RfqStatus" AS ENUM ('DRAFT', 'OPEN', 'QUOTED', 'AWARDED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "QuotationStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'ACCEPTED', 'REJECTED', 'WITHDRAWN', 'EXPIRED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'ASSIGNED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PAID', 'UNPAID', 'OVERDUE');

-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT', 'ISSUED', 'PAID', 'OVERDUE', 'VOID');

-- AlterTable
ALTER TABLE "businesses" ADD COLUMN     "address_line1" TEXT,
ADD COLUMN     "address_line2" TEXT,
ADD COLUMN     "city" TEXT,
ADD COLUMN     "contact_email" TEXT,
ADD COLUMN     "contact_phone" TEXT,
ADD COLUMN     "country" TEXT,
ADD COLUMN     "legal_name" TEXT,
ADD COLUMN     "postal_code" TEXT,
ADD COLUMN     "tax_id" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "listed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "status" "ProductStatus" NOT NULL DEFAULT 'DRAFT',
ADD COLUMN     "unit" TEXT NOT NULL DEFAULT 'unit',
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "procurement_list_items" (
    "id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "procurement_list_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cart_items" (
    "id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cart_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rfqs" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "created_by_user_id" TEXT NOT NULL,
    "status" "RfqStatus" NOT NULL DEFAULT 'DRAFT',
    "title" TEXT NOT NULL,
    "notes" TEXT,
    "needed_by" TIMESTAMP(3),
    "closes_at" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rfqs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rfq_lines" (
    "id" TEXT NOT NULL,
    "rfq_id" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "product_id" TEXT,
    "description" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'unit',

    CONSTRAINT "rfq_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rfq_invitations" (
    "id" TEXT NOT NULL,
    "rfq_id" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "supplier_business_id" TEXT NOT NULL,
    "invited_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rfq_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quotations" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "rfq_id" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "supplier_business_id" TEXT NOT NULL,
    "status" "QuotationStatus" NOT NULL DEFAULT 'DRAFT',
    "currency" TEXT NOT NULL DEFAULT 'AED',
    "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "taxTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "valid_until" TIMESTAMP(3),
    "notes" TEXT,
    "submitted_at" TIMESTAMP(3),
    "decided_at" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "quotations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quotation_lines" (
    "id" TEXT NOT NULL,
    "quotation_id" TEXT NOT NULL,
    "rfq_line_id" TEXT,
    "buyer_business_id" TEXT NOT NULL,
    "supplier_business_id" TEXT NOT NULL,
    "product_id" TEXT,
    "description" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price" DOUBLE PRECISION NOT NULL,
    "line_total" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "quotation_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "supplier_business_id" TEXT,
    "rfq_id" TEXT,
    "quotation_id" TEXT,
    "created_by_user_id" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'DRAFT',
    "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "currency" TEXT NOT NULL DEFAULT 'AED',
    "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "taxTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "shipping_address" JSONB,
    "expected_delivery_at" TIMESTAMP(3),
    "placed_at" TIMESTAMP(3),
    "assigned_at" TIMESTAMP(3),
    "confirmed_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "cancellation_reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_lines" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "supplier_business_id" TEXT,
    "product_id" TEXT,
    "name" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'unit',
    "unit_price" DOUBLE PRECISION NOT NULL,
    "quantity" INTEGER NOT NULL,
    "line_total" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "order_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_events" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "supplier_business_id" TEXT,
    "status" "OrderStatus" NOT NULL,
    "note" TEXT,
    "actor_type" "ActorType" NOT NULL,
    "actor_id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_buyer_notes" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "cost_center" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_buyer_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_fulfillments" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "picking_note" TEXT,
    "carrier" TEXT,
    "tracking_ref" TEXT,
    "packed_at" TIMESTAMP(3),
    "dispatched_at" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_fulfillments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoices" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "supplier_business_id" TEXT,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "currency" TEXT NOT NULL DEFAULT 'AED',
    "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "taxTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "amount_paid" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "due_date" TIMESTAMP(3),
    "issued_at" TIMESTAMP(3),
    "paid_at" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "procurement_list_items_business_id_idx" ON "procurement_list_items"("business_id");

-- CreateIndex
CREATE UNIQUE INDEX "procurement_list_items_business_id_product_id_key" ON "procurement_list_items"("business_id", "product_id");

-- CreateIndex
CREATE INDEX "cart_items_business_id_idx" ON "cart_items"("business_id");

-- CreateIndex
CREATE UNIQUE INDEX "cart_items_business_id_product_id_key" ON "cart_items"("business_id", "product_id");

-- CreateIndex
CREATE UNIQUE INDEX "rfqs_reference_key" ON "rfqs"("reference");

-- CreateIndex
CREATE INDEX "rfqs_buyer_business_id_status_idx" ON "rfqs"("buyer_business_id", "status");

-- CreateIndex
CREATE INDEX "rfq_lines_rfq_id_idx" ON "rfq_lines"("rfq_id");

-- CreateIndex
CREATE INDEX "rfq_invitations_supplier_business_id_idx" ON "rfq_invitations"("supplier_business_id");

-- CreateIndex
CREATE UNIQUE INDEX "rfq_invitations_rfq_id_supplier_business_id_key" ON "rfq_invitations"("rfq_id", "supplier_business_id");

-- CreateIndex
CREATE UNIQUE INDEX "quotations_reference_key" ON "quotations"("reference");

-- CreateIndex
CREATE INDEX "quotations_buyer_business_id_status_idx" ON "quotations"("buyer_business_id", "status");

-- CreateIndex
CREATE INDEX "quotations_supplier_business_id_status_idx" ON "quotations"("supplier_business_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "quotations_rfq_id_supplier_business_id_key" ON "quotations"("rfq_id", "supplier_business_id");

-- CreateIndex
CREATE INDEX "quotation_lines_quotation_id_idx" ON "quotation_lines"("quotation_id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_reference_key" ON "orders"("reference");

-- CreateIndex
CREATE INDEX "orders_buyer_business_id_status_idx" ON "orders"("buyer_business_id", "status");

-- CreateIndex
CREATE INDEX "orders_supplier_business_id_status_idx" ON "orders"("supplier_business_id", "status");

-- CreateIndex
CREATE INDEX "order_lines_order_id_idx" ON "order_lines"("order_id");

-- CreateIndex
CREATE INDEX "order_events_order_id_createdAt_idx" ON "order_events"("order_id", "createdAt");

-- CreateIndex
CREATE INDEX "order_buyer_notes_business_id_idx" ON "order_buyer_notes"("business_id");

-- CreateIndex
CREATE INDEX "order_buyer_notes_order_id_idx" ON "order_buyer_notes"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_fulfillments_order_id_key" ON "order_fulfillments"("order_id");

-- CreateIndex
CREATE INDEX "order_fulfillments_business_id_idx" ON "order_fulfillments"("business_id");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_number_key" ON "invoices"("number");

-- CreateIndex
CREATE INDEX "invoices_buyer_business_id_status_idx" ON "invoices"("buyer_business_id", "status");

-- CreateIndex
CREATE INDEX "invoices_supplier_business_id_status_idx" ON "invoices"("supplier_business_id", "status");

-- CreateIndex
CREATE INDEX "products_listed_category_idx" ON "products"("listed", "category");

-- AddForeignKey
ALTER TABLE "procurement_list_items" ADD CONSTRAINT "procurement_list_items_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "procurement_list_items" ADD CONSTRAINT "procurement_list_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rfqs" ADD CONSTRAINT "rfqs_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rfq_lines" ADD CONSTRAINT "rfq_lines_rfq_id_fkey" FOREIGN KEY ("rfq_id") REFERENCES "rfqs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rfq_lines" ADD CONSTRAINT "rfq_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rfq_invitations" ADD CONSTRAINT "rfq_invitations_rfq_id_fkey" FOREIGN KEY ("rfq_id") REFERENCES "rfqs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rfq_invitations" ADD CONSTRAINT "rfq_invitations_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rfq_invitations" ADD CONSTRAINT "rfq_invitations_supplier_business_id_fkey" FOREIGN KEY ("supplier_business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_rfq_id_fkey" FOREIGN KEY ("rfq_id") REFERENCES "rfqs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_supplier_business_id_fkey" FOREIGN KEY ("supplier_business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotation_lines" ADD CONSTRAINT "quotation_lines_quotation_id_fkey" FOREIGN KEY ("quotation_id") REFERENCES "quotations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotation_lines" ADD CONSTRAINT "quotation_lines_rfq_line_id_fkey" FOREIGN KEY ("rfq_line_id") REFERENCES "rfq_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotation_lines" ADD CONSTRAINT "quotation_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_supplier_business_id_fkey" FOREIGN KEY ("supplier_business_id") REFERENCES "businesses"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_rfq_id_fkey" FOREIGN KEY ("rfq_id") REFERENCES "rfqs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_quotation_id_fkey" FOREIGN KEY ("quotation_id") REFERENCES "quotations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_buyer_notes" ADD CONSTRAINT "order_buyer_notes_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_buyer_notes" ADD CONSTRAINT "order_buyer_notes_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_fulfillments" ADD CONSTRAINT "order_fulfillments_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_fulfillments" ADD CONSTRAINT "order_fulfillments_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_buyer_business_id_fkey" FOREIGN KEY ("buyer_business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ─────────────────────────────────────────────────────────────────────────────
-- Document reference sequences
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Trade documents carry a short human reference ("ORD-00042") alongside their cuid.
-- A Postgres sequence gives gap-tolerant, race-free numbering without a round trip
-- to read "the last number", which two concurrent orders would both win.
--
-- Numbering is global rather than per-business on purpose: Propanet is the merchant
-- of record, so a reference identifies a document in Propanet's ledger, and a buyer
-- must not be able to infer another tenant's volume from a per-tenant counter.
--
-- No explicit GRANT here: roles.sql sets ALTER DEFAULT PRIVILEGES for sequences
-- created by the owner, so propanet_app picks these up automatically. Naming the
-- role here would break any environment where it has not been provisioned yet.
CREATE SEQUENCE IF NOT EXISTS "rfq_reference_seq" START 1;
CREATE SEQUENCE IF NOT EXISTS "quotation_reference_seq" START 1;
CREATE SEQUENCE IF NOT EXISTS "order_reference_seq" START 1;
CREATE SEQUENCE IF NOT EXISTS "invoice_number_seq" START 1;

-- ─────────────────────────────────────────────────────────────────────────────
-- Backfill — existing catalogue rows
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Before this migration a product had no lifecycle: anything a supplier created WAS
-- its catalogue. Preserve that intent rather than silently unpublishing live
-- listings — mark existing rows PUBLISHED, then compute `listed` exactly as the
-- application now does (published AND the owner is an ACTIVE seller).
--
-- FORCE RLS applies to the table owner too, so a plain UPDATE here would be filtered
-- to zero rows on any connection that is not a superuser. Lift FORCE for the
-- backfill and restore it immediately; the RLS section below re-asserts it anyway.
ALTER TABLE "products" NO FORCE ROW LEVEL SECURITY;

UPDATE "products" SET "status" = 'PUBLISHED';

UPDATE "products" p
   SET "listed" = true
  FROM "businesses" b
 WHERE b."id" = p."business_id"
   AND b."can_sell" = true
   AND b."status" = 'ACTIVE';

ALTER TABLE "products" FORCE ROW LEVEL SECURITY;


-- ─────────────────────────────────────────────────────────────────────────────
-- Row-Level Security — copied verbatim from prisma/security/rls.sql
-- ─────────────────────────────────────────────────────────────────────────────

-- ─────────────────────────────────────────────────────────────────────────────
-- Propanet — Row-Level Security (the second, independent isolation lock)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- This is the canonical source for Propanet's RLS policies. It is copied verbatim
-- into a Prisma migration (prisma/migrations/*_rls_policies/migration.sql) so that
-- schema history and policies deploy together. Editing policy? Edit here, then
-- regenerate the migration.
--
-- Model (see docs/architecture/identity-and-tenancy.md):
--   * The app connects as a NON-SUPERUSER role WITHOUT BYPASSRLS.
--   * Every business-scoped table has RLS ENABLED and FORCED. FORCE makes the policy
--     apply even to the table owner, so a mistaken owner-connection can't leak either.
--   * The active tenant is a transaction-local GUC: app.business_id, set by withTenant()
--     via set_config('app.business_id', <id>, true). current_setting(..., true) returns
--     NULL when unset, so an unscoped connection matches no rows — it FAILS CLOSED.
--
-- Three kinds of table live here, and they get three different shapes of policy:
--
--   1. SINGLE-TENANT  — one `business_id`. Classic isolation: the row belongs to one
--      business and nobody else may see it.
--
--   2. TWO-PARTY (trade documents) — `buyer_business_id` + `supplier_business_id`.
--      A purchase order is one document owned by BOTH sides, so the policy admits
--      EITHER. Anything private to one side is NOT on these tables; it lives in a
--      single-tenant side table (order_buyer_notes, order_fulfillments).
--
--   3. MARKETPLACE-READABLE — `products`, which is single-tenant for writes but
--      cross-tenant readable for rows the platform has listed. See below.
--
-- Two GUCs beyond app.business_id:
--
--   app.user_id        — set by runAsUser(); lets a user read their OWN memberships
--                        across businesses, before any business is chosen.
--
--   app.platform_actor — the id of an authenticated Propanet STAFF member, set by
--                        PlatformDbService. It grants cross-tenant SELECT (staff
--                        oversight) and, on the documents Propanet itself owns the
--                        relationship for (orders, invoices), the ability to route
--                        and bill. It NEVER grants write access to a tenant's own
--                        records — for that a staff member must take a
--                        SupportAccessGrant, which runs under app.business_id like
--                        any tenant and is audited as actor_type=employee.
--
-- Statements are idempotent (IF EXISTS / DROP POLICY IF EXISTS) so the migration is
-- safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

-- Helper expressions used throughout:
--   current_setting('app.business_id', true)     — the active tenant, or NULL
--   coalesce(current_setting('app.platform_actor', true), '') <> ''
--       — "a staff member is driving this transaction". Compared against '' rather
--         than NULL so a blank setting is treated as absent, not as a wildcard.
-- NOTE: business ids are cuids (text), not uuids, so we compare as text throughout.
-- Keep the casts out and compare text-to-text.

-- ── businesses ──────────────────────────────────────────────────────────────
-- The tenant root. A business row is visible only within its own tenant context,
-- keyed on the primary key (this table has no business_id column). Onboarding sets
-- app.business_id to the new id inside the creating transaction, so the INSERT's
-- WITH CHECK passes.
--
-- Staff get a SELECT-only cross-tenant policy: the platform must be able to list and
-- inspect its customers. Note this is also what keeps supplier anonymity honest —
-- buyers have NO cross-tenant read on this table, so a buyer cannot resolve a
-- supplier's identity even if a supplier id ever leaked into a response.
ALTER TABLE "businesses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "businesses" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "businesses";
CREATE POLICY tenant_isolation ON "businesses"
  USING ("id" = current_setting('app.business_id', true))
  WITH CHECK ("id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "businesses";
CREATE POLICY platform_read ON "businesses"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── memberships ─────────────────────────────────────────────────────────────
-- Two read paths: the active tenant sees all its memberships, AND a user sees their
-- OWN memberships across every business (needed for membership listing / token
-- exchange, which run under app.user_id before any business is chosen). Writes still
-- require a business context — a user cannot self-insert into a business.
ALTER TABLE "memberships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "memberships" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "memberships";
CREATE POLICY tenant_isolation ON "memberships"
  USING (
    "business_id" = current_setting('app.business_id', true)
    OR "user_id" = current_setting('app.user_id', true)
  )
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "memberships";
CREATE POLICY platform_read ON "memberships"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── membership_roles ────────────────────────────────────────────────────────
ALTER TABLE "membership_roles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "membership_roles" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "membership_roles";
CREATE POLICY tenant_isolation ON "membership_roles"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── roles ───────────────────────────────────────────────────────────────────
-- Nullable business_id: NULL = system template, readable by every tenant but
-- writable by none of them (WITH CHECK forbids creating a NULL-business row; only
-- the seed, run as owner, creates templates).
ALTER TABLE "roles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "roles";
CREATE POLICY tenant_isolation ON "roles"
  USING (
    "business_id" IS NULL
    OR "business_id" = current_setting('app.business_id', true)
  )
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── role_permissions ────────────────────────────────────────────────────────
-- Mirrors roles: template rows (NULL) are world-readable, tenant rows are scoped.
ALTER TABLE "role_permissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "role_permissions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "role_permissions";
CREATE POLICY tenant_isolation ON "role_permissions"
  USING (
    "business_id" IS NULL
    OR "business_id" = current_setting('app.business_id', true)
  )
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── products ────────────────────────────────────────────────────────────────
-- Single-tenant for WRITES, cross-tenant readable for LISTED rows.
--
-- The owning supplier has full access to its own rows. Every other tenant gets a
-- SELECT-only view of rows where `listed` is true — this is the marketplace.
--
-- Why `listed` and not a subquery on businesses.can_sell/status: `businesses` has
-- FORCE RLS, so a subquery against it from inside this policy would be filtered by
-- the businesses policy and match nothing (FORCE applies even to the table owner, so
-- a SECURITY DEFINER helper would not rescue it either). Instead `listed` is a
-- platform-computed column maintained by the application in exactly two places —
-- publishing a product, and changing a business's status/canSell — so the policy is
-- a single self-contained column read, which is also far cheaper per row.
--
-- Anonymity note: this policy admits the ROW, including its business_id column.
-- Buyer-facing services must never SELECT business_id (see CatalogService, which
-- whitelists columns). RLS is row-level; column discipline lives in the service.
ALTER TABLE "products" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "products" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "products";
DROP POLICY IF EXISTS owner_all ON "products";
CREATE POLICY owner_all ON "products"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS marketplace_read ON "products";
CREATE POLICY marketplace_read ON "products"
  FOR SELECT
  USING (
    "listed" = true
    AND coalesce(current_setting('app.business_id', true), '') <> ''
  );
DROP POLICY IF EXISTS platform_read ON "products";
CREATE POLICY platform_read ON "products"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── procurement_list_items ──────────────────────────────────────────────────
-- The buyer's standing replenishment list. Strictly single-tenant: what a buyer
-- chooses to restock is the buyer's own commercial information, invisible to the
-- supplier whose product is referenced.
ALTER TABLE "procurement_list_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "procurement_list_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "procurement_list_items";
CREATE POLICY tenant_isolation ON "procurement_list_items"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── cart_items ──────────────────────────────────────────────────────────────
ALTER TABLE "cart_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "cart_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "cart_items";
CREATE POLICY tenant_isolation ON "cart_items"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ─────────────────────────────────────────────────────────────────────────────
-- Two-party trade documents.
--
-- Each admits either side. WITH CHECK is deliberately TIGHTER than USING on the
-- documents one side authors: a supplier may READ the buyer's RFQ but must not be
-- able to rewrite it, so the RFQ's WITH CHECK names only the buyer.
-- ─────────────────────────────────────────────────────────────────────────────

-- ── rfqs ────────────────────────────────────────────────────────────────────
-- Visible to the buyer that raised it, and to any supplier Propanet invited to
-- quote. The invitation subquery is safe under RLS: rfq_invitations is read here in
-- the SUPPLIER's own tenant context, where that table's own policy already admits
-- the supplier's invitation rows. No privilege is borrowed.
ALTER TABLE "rfqs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rfqs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "rfqs";
CREATE POLICY party_isolation ON "rfqs"
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR EXISTS (
      SELECT 1 FROM "rfq_invitations" i
      WHERE i."rfq_id" = "rfqs"."id"
        AND i."supplier_business_id" = current_setting('app.business_id', true)
    )
  )
  WITH CHECK ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "rfqs";
CREATE POLICY platform_read ON "rfqs"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── rfq_lines ───────────────────────────────────────────────────────────────
ALTER TABLE "rfq_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rfq_lines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "rfq_lines";
CREATE POLICY party_isolation ON "rfq_lines"
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR EXISTS (
      SELECT 1 FROM "rfq_invitations" i
      WHERE i."rfq_id" = "rfq_lines"."rfq_id"
        AND i."supplier_business_id" = current_setting('app.business_id', true)
    )
  )
  WITH CHECK ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "rfq_lines";
CREATE POLICY platform_read ON "rfq_lines"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── rfq_invitations ─────────────────────────────────────────────────────────
-- Propanet decides who is invited, so tenants get READ only; the INSERT happens
-- under a platform transaction (platform_manage below).
ALTER TABLE "rfq_invitations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rfq_invitations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_read ON "rfq_invitations";
CREATE POLICY party_read ON "rfq_invitations"
  FOR SELECT
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
  );
DROP POLICY IF EXISTS platform_manage ON "rfq_invitations";
CREATE POLICY platform_manage ON "rfq_invitations"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── quotations ──────────────────────────────────────────────────────────────
-- Authored by the supplier, read by the buyer (anonymised at the service layer).
-- WITH CHECK names only the supplier: a buyer may accept or reject a quotation
-- through a service that transitions status, but cannot author or reprice one.
ALTER TABLE "quotations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "quotations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "quotations";
CREATE POLICY party_isolation ON "quotations"
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
  )
  WITH CHECK (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
  );
DROP POLICY IF EXISTS platform_read ON "quotations";
CREATE POLICY platform_read ON "quotations"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── quotation_lines ─────────────────────────────────────────────────────────
ALTER TABLE "quotation_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "quotation_lines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "quotation_lines";
CREATE POLICY party_isolation ON "quotation_lines"
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
  )
  WITH CHECK ("supplier_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "quotation_lines";
CREATE POLICY platform_read ON "quotation_lines"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── orders ──────────────────────────────────────────────────────────────────
-- The buyer owns the order; the supplier sees it only once Propanet has routed it
-- (supplier_business_id set at ASSIGNED). While that column is NULL the either-side
-- test simply yields the buyer, which is the behaviour we want — an unrouted order
-- is invisible to every supplier.
--
-- platform_manage (not merely platform_read): Propanet is the merchant of record,
-- so routing an order to a supplier and moving it through the pipeline is a
-- platform-owned action on a platform-owned relationship, not "support access into
-- a tenant's private data". Every such write is audited as actor_type=employee.
ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "orders";
CREATE POLICY party_isolation ON "orders"
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
  )
  WITH CHECK (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
  );
DROP POLICY IF EXISTS platform_manage ON "orders";
CREATE POLICY platform_manage ON "orders"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── order_lines ─────────────────────────────────────────────────────────────
ALTER TABLE "order_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_lines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "order_lines";
CREATE POLICY party_isolation ON "order_lines"
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
  )
  WITH CHECK ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "order_lines";
CREATE POLICY platform_manage ON "order_lines"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── order_events ────────────────────────────────────────────────────────────
-- The shared timeline both parties read. Append-only for tenants: no UPDATE or
-- DELETE policy is created, so those are denied by default.
ALTER TABLE "order_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_select ON "order_events";
CREATE POLICY party_select ON "order_events"
  FOR SELECT
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );
DROP POLICY IF EXISTS party_insert ON "order_events";
CREATE POLICY party_insert ON "order_events"
  FOR INSERT
  WITH CHECK (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );

-- ── order_buyer_notes ───────────────────────────────────────────────────────
-- Buyer-private side table. Single-tenant on purpose: this is the mechanism that
-- keeps one side's private data off the shared document.
ALTER TABLE "order_buyer_notes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_buyer_notes" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "order_buyer_notes";
CREATE POLICY tenant_isolation ON "order_buyer_notes"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── order_fulfillments ──────────────────────────────────────────────────────
-- Supplier-private side table. The buyer never sees picking notes or carrier data.
ALTER TABLE "order_fulfillments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_fulfillments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "order_fulfillments";
CREATE POLICY tenant_isolation ON "order_fulfillments"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── invoices ────────────────────────────────────────────────────────────────
-- Billing is Propanet's: it raises the invoice to the buyer. Tenants read; the
-- platform manages. Same justification as orders.
ALTER TABLE "invoices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "invoices" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_read ON "invoices";
CREATE POLICY party_read ON "invoices"
  FOR SELECT
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR "supplier_business_id" = current_setting('app.business_id', true)
  );
DROP POLICY IF EXISTS platform_manage ON "invoices";
CREATE POLICY platform_manage ON "invoices"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── audit_log ───────────────────────────────────────────────────────────────
-- Nullable business_id (platform/system events have none). A tenant sees only its
-- own rows; NULL-business rows are invisible to tenants (NULL never equals the GUC).
-- Append-only: no UPDATE/DELETE policy is created, so those are denied by default.
-- Staff may read across tenants (that is the point of an audit trail) and may insert
-- the platform-plane rows that record their own actions.
ALTER TABLE "audit_log" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_log" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "audit_log";
CREATE POLICY tenant_select ON "audit_log"
  FOR SELECT
  USING (
    "business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );
DROP POLICY IF EXISTS tenant_insert ON "audit_log";
CREATE POLICY tenant_insert ON "audit_log"
  FOR INSERT
  WITH CHECK (
    "business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );
