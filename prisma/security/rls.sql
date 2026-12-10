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
-- Four kinds of table live here, and they get different shapes of policy:
--
--   1. SINGLE-TENANT  — one `business_id`. Classic isolation: the row belongs to one
--      business and nobody else may see it. Supplier-owned commercial documents
--      (purchase_orders, supplier_payables) and buyer-owned ones Propanet authors
--      (buyer_quotes) are of this kind, plus a platform arm.
--
--   2. BUYER- or SUPPLIER-OWNED documents keyed by `buyer_business_id` /
--      `supplier_business_id` (orders, invoices, RFQs / quotations). Only that party
--      and Propanet read them.
--
--   3. TWO-PARTY — rfq_invitations alone now: an invitation is read by the buyer
--      (its own request) and by the invited supplier. Since Propanet became the
--      merchant of record in practice (2026-09-26), no commercial document is shared
--      between a buyer and a supplier: see "The commercial model" below.
--
--   4. PLATFORM-OWNED — Propanet's catalogue (customer-readable while listed) and its
--      sourcing records (no tenant policy at all).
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

-- Staff change a business's standing and capabilities (suspend, reinstate, allow to
-- sell) — the account record is Propanet's own (rule 8). Row-level like
-- products.platform_listing: RLS cannot narrow columns, so
-- PlatformOversightService.updateBusinessStanding writes only status/canBuy/canSell,
-- and every such write is audited.
DROP POLICY IF EXISTS platform_standing ON "businesses";
CREATE POLICY platform_standing ON "businesses"
  FOR UPDATE
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- A signed-in user choosing which business to act as (runAsUser, app.user_id only)
-- must be able to read the businesses they belong to — the workspace picker shows
-- their names and capabilities. Admits exactly those rows: the subquery reads
-- `memberships` under the same app.user_id, where its self_read policy already
-- confines it to the user's own rows. No other GUC widens it, so a tenant context
-- still sees only its own business and a buyer still cannot resolve a supplier.
DROP POLICY IF EXISTS member_read ON "businesses";
CREATE POLICY member_read ON "businesses"
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM "memberships" m
      WHERE m."business_id" = "businesses"."id"
        AND m."user_id" = current_setting('app.user_id', true)
    )
  );

-- ── memberships ─────────────────────────────────────────────────────────────
-- Two read paths: the active tenant sees all its memberships, AND a user sees their
-- OWN memberships across every business (needed for membership listing / token
-- exchange, which run under app.user_id before any business is chosen).
--
-- The user path is SELECT-only. Folding it into the ALL policy would let a
-- user-scoped transaction delete its own memberships anywhere; writes require a
-- business context — a user cannot self-insert into, or remove themselves from, a
-- business.
ALTER TABLE "memberships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "memberships" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "memberships";
CREATE POLICY tenant_isolation ON "memberships"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS self_read ON "memberships";
CREATE POLICY self_read ON "memberships"
  FOR SELECT
  USING ("user_id" = current_setting('app.user_id', true));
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

-- Staff read a member's roles wherever they read the membership — "who can act for
-- this business, and as what" is the same question, and half an answer is worse than
-- none. Writes are untouched: the tenant_isolation WITH CHECK above still demands a
-- business scope, which on the staff plane only withProvisioning() sets.
DROP POLICY IF EXISTS platform_read ON "membership_roles";
CREATE POLICY platform_read ON "membership_roles"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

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

-- Staff read every role, including ones a business authored for itself — otherwise a
-- membership_role pointing at a tenant-authored role would resolve to nothing on the
-- staff plane and a member would appear to hold no role at all.
DROP POLICY IF EXISTS platform_read ON "roles";
CREATE POLICY platform_read ON "roles"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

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

-- ─────────────────────────────────────────────────────────────────────────────
-- The commercial model: Propanet between two separate relationships.
--
--   SUPPLIER-OWNED  supplier offers (products), supplier quotations, purchase orders,
--                   payables and payouts. The supplier and Propanet read them; a
--                   buyer's context matches no row.
--   BUYER-OWNED     RFQs, Propanet's quotes, orders, invoices and payments. The buyer
--                   and Propanet read them; a supplier's context matches no row
--                   (except an RFQ it was invited to price, and never who asked).
--   PLATFORM-OWNED  Propanet's catalogue and its sourcing records. The catalogue is
--                   readable by any customer while listed; sourcing (which supplier,
--                   at what cost) has no tenant policy at all.
--
-- No table is readable by both a buyer and a supplier except rfq_invitations (which
-- names the invited supplier to itself, and the buyer id to nobody through the API).
-- That is the structural half of "the buyer never learns the supplier, and the
-- supplier never learns Propanet's price"; the serializers are the other half.
-- ─────────────────────────────────────────────────────────────────────────────

-- ── products (supplier offers) ──────────────────────────────────────────────
-- The supplier's own offers to Propanet: owner-only for tenants. Buyers shop
-- catalog_products and have no path to this table at all — the old marketplace_read
-- policy, which admitted every listed row (business_id included) to any tenant, is
-- dropped. A supplier's cost, SKU, description and image URLs therefore cannot reach
-- a buyer even through a serializer mistake.
ALTER TABLE "products" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "products" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "products";
DROP POLICY IF EXISTS marketplace_read ON "products";
DROP POLICY IF EXISTS owner_all ON "products";
CREATE POLICY owner_all ON "products"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "products";
CREATE POLICY platform_read ON "products"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');
-- Propanet writes two things on a supplier's offer: `listed` (when the supplier's
-- standing changes, or an offer lapses) and `catalog_product_id` (sourcing: which of
-- Propanet's products this offer supplies), plus the stock movements a purchase order
-- commits. RLS cannot narrow columns, so PlatformOversightService, CatalogAdminService
-- and PurchaseOrdersService are the only writers and touch only those. Any other staff
-- change to an offer goes through a SupportAccessGrant.
DROP POLICY IF EXISTS platform_listing ON "products";
CREATE POLICY platform_listing ON "products"
  FOR UPDATE
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');
-- Suppliers no longer create offers: an offer is Propanet assigning a supplier to one
-- of its catalogue products, created when staff approve the supplier's product
-- request (ProductRequestsService, the only platform writer of new rows). The row is
-- the supplier's from then on, under owner_all.
DROP POLICY IF EXISTS platform_assign ON "products";
CREATE POLICY platform_assign ON "products"
  FOR INSERT
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── catalog_products (Propanet's catalogue) ─────────────────────────────────
-- What buyers shop. Readable by any tenant context while listed; written only by
-- Propanet. `listed` (a boolean, like products.listed before it) is the only column
-- the policy reads, so the storefront's browse indexes stay usable under RLS.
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

-- ── catalog_product_sourcing ────────────────────────────────────────────────
-- Which offer Propanet sources a product from, and what it cost when priced.
-- Platform-only: no tenant policy exists, so every tenant context reads nothing.
ALTER TABLE "catalog_product_sourcing" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "catalog_product_sourcing" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_manage ON "catalog_product_sourcing";
CREATE POLICY platform_manage ON "catalog_product_sourcing"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── catalog_offer_prices ────────────────────────────────────────────────────
-- Propanet's stored selling price for units sourced from each supplier offer.
-- Platform-only: a buyer is priced through Propanet's systemStep, never by reading it.
ALTER TABLE "catalog_offer_prices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "catalog_offer_prices" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_manage ON "catalog_offer_prices";
CREATE POLICY platform_manage ON "catalog_offer_prices"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── procurement_list_items ──────────────────────────────────────────────────
-- The buyer's standing replenishment list. Strictly single-tenant.
ALTER TABLE "procurement_list_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "procurement_list_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "procurement_list_items";
CREATE POLICY tenant_isolation ON "procurement_list_items"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
-- Staff read it on the buyer's business page (account oversight). Read only.
DROP POLICY IF EXISTS platform_read ON "procurement_list_items";
CREATE POLICY platform_read ON "procurement_list_items"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── cart_items ──────────────────────────────────────────────────────────────
ALTER TABLE "cart_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "cart_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "cart_items";
CREATE POLICY tenant_isolation ON "cart_items"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
-- Staff read the basket on the buyer's business page. Read only: staff never edit it.
DROP POLICY IF EXISTS platform_read ON "cart_items";
CREATE POLICY platform_read ON "cart_items"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── rfqs ────────────────────────────────────────────────────────────────────
-- Buyer-owned. Visible to the buyer that raised it and to any supplier Propanet
-- invited to price it. The invitation subquery is safe under RLS: rfq_invitations is
-- read here in the SUPPLIER's own tenant context, where that table's own policy
-- already admits the supplier's invitation rows. No privilege is borrowed.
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
-- Propanet's bookkeeping on the buyer's request: marking it QUOTED when Propanet
-- sends a quote (and back to OPEN if that quote is withdrawn), and EXPIRED when its
-- deadline passes unanswered. Only between those states — awarding and cancelling
-- are the buyer's decisions, so the platform can never write AWARDED or CANCELLED.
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

-- ── quotations (a supplier's prices to Propanet) ────────────────────────────
-- Supplier-owned. The buyer arm is gone: a buyer reads Propanet's quote
-- (buyer_quotes), never the supplier's quotation behind it. Propanet reads every
-- quotation and decides it (accepts the one it sourced from, rejects the rest).
ALTER TABLE "quotations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "quotations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "quotations";
DROP POLICY IF EXISTS supplier_isolation ON "quotations";
CREATE POLICY supplier_isolation ON "quotations"
  USING ("supplier_business_id" = current_setting('app.business_id', true))
  WITH CHECK ("supplier_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "quotations";
CREATE POLICY platform_read ON "quotations"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');
-- Status only (QuotationsService/BuyerQuotesService are the writers): Propanet
-- deciding a quotation it received, never repricing it.
DROP POLICY IF EXISTS platform_decide ON "quotations";
CREATE POLICY platform_decide ON "quotations"
  FOR UPDATE
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── quotation_lines ─────────────────────────────────────────────────────────
ALTER TABLE "quotation_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "quotation_lines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "quotation_lines";
DROP POLICY IF EXISTS supplier_isolation ON "quotation_lines";
CREATE POLICY supplier_isolation ON "quotation_lines"
  USING ("supplier_business_id" = current_setting('app.business_id', true))
  WITH CHECK ("supplier_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "quotation_lines";
CREATE POLICY platform_read ON "quotation_lines"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── buyer_quotes (Propanet's quote to a buyer) ──────────────────────────────
-- Buyer-owned, platform-authored. The buyer never sees a draft, and may move a SENT
-- quote only to ACCEPTED or REJECTED — enforced here, not merely by the service, so
-- no buyer code path can reprice, resurrect or re-date a quote.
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

-- ── buyer_quote_lines ───────────────────────────────────────────────────────
-- Read-only for the buyer, and only once the quote is sent: the subquery reads
-- buyer_quotes under the buyer's own context, whose policy already hides drafts.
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

-- ── buyer_quote_sources / buyer_quote_line_sources ──────────────────────────
-- Which supplier quotation a buyer quote was priced from, and the cost per line.
-- Platform-only: no tenant policy exists on either.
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

-- ── orders (Propanet → buyer) ───────────────────────────────────────────────
-- Buyer-owned: the buyer and Propanet, nobody else. There is no supplier column to
-- admit a supplier by — the supplier works from its purchase order. The buyer may
-- place and update (cancel) its own orders but never delete one.
--
-- platform_manage: Propanet is the merchant of record, so routing an order and
-- moving it through fulfilment is a platform-owned action on a platform-owned
-- relationship. Every such write is audited.
ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "orders";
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
DROP POLICY IF EXISTS platform_manage ON "orders";
CREATE POLICY platform_manage ON "orders"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── order_lines ─────────────────────────────────────────────────────────────
-- A placed line is a price snapshot: the buyer may insert its own lines at checkout
-- and read them, and no tenant can ever update or delete one.
ALTER TABLE "order_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_lines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_isolation ON "order_lines";
DROP POLICY IF EXISTS buyer_read ON "order_lines";
CREATE POLICY buyer_read ON "order_lines"
  FOR SELECT
  USING ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS buyer_insert ON "order_lines";
CREATE POLICY buyer_insert ON "order_lines"
  FOR INSERT
  WITH CHECK ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "order_lines";
CREATE POLICY platform_manage ON "order_lines"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── order_line_allocations ──────────────────────────────────────────────────
-- Propanet's sourcing plan: which supplier supplies which share of an order line,
-- at what planned and verified cost. Platform-only — no tenant policy exists, so
-- neither the buyer nor any supplier reads a row of it.
ALTER TABLE "order_line_allocations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_line_allocations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_manage ON "order_line_allocations";
CREATE POLICY platform_manage ON "order_line_allocations"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── order_price_revisions / order_price_revision_lines ──────────────────────
-- Propanet's proposed change to a placed order's price. Buyer-owned: the buyer reads
-- its own and decides; no tenant may write — Propanet records the proposal, and
-- applies the buyer's decision as `system` inside the buyer's own transaction.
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

-- ── order_events ────────────────────────────────────────────────────────────
-- The buyer's order timeline. Append-only for everyone: no UPDATE or DELETE policy
-- exists, so those are denied by default.
ALTER TABLE "order_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_select ON "order_events";
CREATE POLICY party_select ON "order_events"
  FOR SELECT
  USING (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );
DROP POLICY IF EXISTS party_insert ON "order_events";
CREATE POLICY party_insert ON "order_events"
  FOR INSERT
  WITH CHECK (
    "buyer_business_id" = current_setting('app.business_id', true)
    OR coalesce(current_setting('app.platform_actor', true), '') <> ''
  );

-- ── order_buyer_notes ───────────────────────────────────────────────────────
-- Buyer-private annotations (cost centres, internal references).
ALTER TABLE "order_buyer_notes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_buyer_notes" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "order_buyer_notes";
CREATE POLICY tenant_isolation ON "order_buyer_notes"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── order_reviews ───────────────────────────────────────────────────────────
-- Buyer-owned: the buyer writes and reads its own; staff read every review to
-- attribute it to the suppliers that delivered the order. No supplier policy — a
-- supplier never reads what a buyer wrote.
ALTER TABLE "order_reviews" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_reviews" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS buyer_all ON "order_reviews";
CREATE POLICY buyer_all ON "order_reviews"
  USING ("buyer_business_id" = current_setting('app.business_id', true))
  WITH CHECK ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_read ON "order_reviews";
CREATE POLICY platform_read ON "order_reviews"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── invoices (Propanet → buyer) ─────────────────────────────────────────────
-- Buyer-owned, platform-managed. A supplier no longer reads the buyer's invoice:
-- what Propanet owes the supplier is a supplier_payables row.
ALTER TABLE "invoices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "invoices" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS party_read ON "invoices";
DROP POLICY IF EXISTS buyer_read ON "invoices";
CREATE POLICY buyer_read ON "invoices"
  FOR SELECT
  USING ("buyer_business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "invoices";
CREATE POLICY platform_manage ON "invoices"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── invoice_payments ────────────────────────────────────────────────────────
-- A ledger: the buyer reads its own payments; Propanet records them. Append-only for
-- everyone — a wrong payment is corrected by a new entry, never by editing history.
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

-- ── purchase_orders (supplier → Propanet) ───────────────────────────────────
-- Supplier-owned. Propanet issues them (there is no tenant INSERT policy); the
-- supplier reads its own and moves them through fulfilment. Nothing on the row names
-- the buyer beyond the delivery address the supplier needs, and nothing carries
-- Propanet's selling price.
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

-- ── purchase_order_lines ────────────────────────────────────────────────────
-- Cost snapshots: read-only to the supplier, never updated once issued.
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

-- ── purchase_order_events ───────────────────────────────────────────────────
-- The purchase order's timeline. Append-only for everyone.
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

-- ── supplier_payables ───────────────────────────────────────────────────────
-- What Propanet owes a supplier: the supplier reads, Propanet manages.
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

-- ── supplier_payments ───────────────────────────────────────────────────────
-- A ledger, append-only like invoice_payments.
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

-- ── pending_work (the outbox) ───────────────────────────────────────────────
-- A tenant transaction may ENQUEUE work, in its own name only, so a side effect
-- commits atomically with the change that causes it (publishing an RFQ enqueues its
-- routing). It can never read the queue — the insert must not use RETURNING — and
-- only Propanet's worker claims, runs and completes jobs.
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

-- ── access_requests ─────────────────────────────────────────────────────────
-- The public contact form's landing table. Not business-scoped — the company that
-- filled it in is not a customer yet — but policied anyway, because it holds the
-- contact details of prospects and the platform's own sales pipeline.
--
-- Deliberately asymmetric: anybody may INSERT (the form is unauthenticated, so the
-- request arrives with no GUC set at all), and only a staff member may read one back
-- or move it through triage. A tenant context therefore cannot enumerate who else
-- has been asking to join — which also means a supplier cannot learn who Propanet is
-- onboarding as a competitor.
--
-- Consequence for the application: the public insert must NOT use RETURNING.
-- Postgres checks returned rows against the SELECT policies, and an anonymous caller
-- has none, so `INSERT … RETURNING` fails with an RLS violation. AccessRequestsService
-- inserts with createMany for exactly this reason.
ALTER TABLE "access_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "access_requests" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS public_submit ON "access_requests";
CREATE POLICY public_submit ON "access_requests"
  FOR INSERT
  WITH CHECK (true);
DROP POLICY IF EXISTS platform_manage ON "access_requests";
CREATE POLICY platform_manage ON "access_requests"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── support_access_grants ───────────────────────────────────────────────────
-- Staff access into one tenant. It carries a business_id, so it is business-scoped
-- and gets forced RLS like anything else — `check:rls` refuses to let a table with
-- that column go unprotected, and it is right to.
--
-- The tenant read is not an afterthought, it is the point: a customer is entitled to
-- see that Propanet opened access to their account, by whom and under which ticket.
-- The matching audit_log rows say the same thing, but this table is the record of the
-- access itself, and a grant nobody outside Propanet could ever see would make the
-- "audited" in "time-boxed, ticket-coded, audited" hollow.
--
-- Writes are staff-only: a tenant must not be able to grant, extend, or quietly
-- revoke access to itself.
ALTER TABLE "support_access_grants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "support_access_grants" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_read ON "support_access_grants";
CREATE POLICY tenant_read ON "support_access_grants"
  FOR SELECT
  USING ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS platform_manage ON "support_access_grants";
CREATE POLICY platform_manage ON "support_access_grants"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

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
