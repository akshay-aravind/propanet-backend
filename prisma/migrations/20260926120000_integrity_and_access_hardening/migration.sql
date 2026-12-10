-- Propanet — integrity and access hardening (production-readiness audit, 2026-09-26).
--
-- The first migration run against a real, RLS-enforcing database with tenants in it
-- surfaced what the unexecuted ones could not. Four independent changes:
--
--   1. RLS: a user can read the businesses they belong to while choosing one.
--      GET /auth/memberships runs under app.user_id alone (no business chosen yet).
--      The memberships policy admitted the user's own rows, but `businesses` had no
--      matching path, so the nested business came back NULL and customer sign-in
--      could not complete. The new SELECT policy admits exactly the businesses the
--      user holds a membership in — the subquery reads `memberships` under the same
--      app.user_id, so no privilege is borrowed.
--
--      At the same time the memberships user-scope becomes SELECT-only. It used to be
--      part of an ALL policy, which let a user-scoped transaction DELETE its own
--      memberships in any business. Nothing did, but nothing should be able to.
--
--   2. CHECK constraints for invariants the application already assumes: stock and
--      money never negative, quantities positive, an invoice never overpaid. The
--      services validate these; the database now refuses them too, so a bug or a
--      race in one code path cannot write an impossible row.
--
--   3. order_fulfillments is keyed per (order, supplier). Staff may re-route an order
--      to another supplier before it is confirmed; with a unique order_id the old
--      supplier's private row (invisible to the new supplier under RLS) blocked the
--      new supplier from ever recording fulfilment.
--
--   4. Two indexes justified by queries that run today:
--      - order_lines(product_id): product deletion counts order lines by product, and
--        the ON DELETE SET NULL foreign key scans the same column.
--      - invoices(order_id): issuing an invoice looks up live invoices for the order.
--
-- Policies are copied verbatim from prisma/security/rls.sql (the canonical source).

-- ── 1. RLS ───────────────────────────────────────────────────────────────────

DROP POLICY IF EXISTS tenant_isolation ON "memberships";
CREATE POLICY tenant_isolation ON "memberships"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS self_read ON "memberships";
CREATE POLICY self_read ON "memberships"
  FOR SELECT
  USING ("user_id" = current_setting('app.user_id', true));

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

-- ── 2. CHECK constraints ─────────────────────────────────────────────────────

ALTER TABLE "products"
  ADD CONSTRAINT "products_price_non_negative" CHECK ("price" >= 0),
  ADD CONSTRAINT "products_stock_non_negative" CHECK ("stock" >= 0);

ALTER TABLE "cart_items"
  ADD CONSTRAINT "cart_items_quantity_positive" CHECK ("quantity" > 0);

ALTER TABLE "rfq_lines"
  ADD CONSTRAINT "rfq_lines_quantity_positive" CHECK ("quantity" > 0);

ALTER TABLE "quotation_lines"
  ADD CONSTRAINT "quotation_lines_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "quotation_lines_amounts_non_negative"
    CHECK ("unit_price" >= 0 AND "line_total" >= 0);

ALTER TABLE "quotations"
  ADD CONSTRAINT "quotations_totals_non_negative"
    CHECK ("subtotal" >= 0 AND "taxTotal" >= 0 AND "total" >= 0);

ALTER TABLE "order_lines"
  ADD CONSTRAINT "order_lines_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "order_lines_amounts_non_negative"
    CHECK ("unit_price" >= 0 AND "line_total" >= 0);

ALTER TABLE "orders"
  ADD CONSTRAINT "orders_totals_non_negative"
    CHECK ("subtotal" >= 0 AND "taxTotal" >= 0 AND "total" >= 0);

ALTER TABLE "invoices"
  ADD CONSTRAINT "invoices_totals_non_negative"
    CHECK ("subtotal" >= 0 AND "taxTotal" >= 0 AND "total" >= 0),
  ADD CONSTRAINT "invoices_amount_paid_within_total"
    CHECK ("amount_paid" >= 0 AND "amount_paid" <= "total");

-- ── 3. Fulfilment keyed per supplier ─────────────────────────────────────────

DROP INDEX IF EXISTS "order_fulfillments_order_id_key";
CREATE UNIQUE INDEX "order_fulfillments_order_id_business_id_key"
  ON "order_fulfillments"("order_id", "business_id");

-- ── 4. Indexes ───────────────────────────────────────────────────────────────

CREATE INDEX IF NOT EXISTS "order_lines_product_id_idx" ON "order_lines"("product_id");
CREATE INDEX IF NOT EXISTS "invoices_order_id_idx" ON "invoices"("order_id");

-- ── 5. Schema drift ──────────────────────────────────────────────────────────
-- Earlier migrations gave these two `updatedAt` columns a database default so
-- existing rows could be backfilled. The schema declares them @updatedAt (set by
-- Prisma on every write), so `prisma migrate diff` reported the default as drift and
-- the next `migrate dev` would have folded it into an unrelated migration.
ALTER TABLE "businesses" ALTER COLUMN "updatedAt" DROP DEFAULT;
ALTER TABLE "products" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- ── 6. Two writes the live run proved impossible ─────────────────────────────
-- Both were written against policies that forbid them, so they failed at runtime
-- (500 / 404) the first time anyone tried.
--
-- a) Submitting a quotation marks the buyer's RFQ QUOTED. The supplier must not be
--    able to write the buyer's RFQ (its WITH CHECK names only the buyer), so the flip
--    is Propanet's automated step, run as the `system` actor. The policy admits
--    exactly OPEN → QUOTED and only for that actor, which no staff login can assume
--    (employee ids are cuids; 'system' is set only by PlatformDbService.runAsSystem).
DROP POLICY IF EXISTS system_mark_quoted ON "rfqs";
CREATE POLICY system_mark_quoted ON "rfqs"
  FOR UPDATE
  USING (
    current_setting('app.platform_actor', true) = 'system'
    AND "status" = 'OPEN'
  )
  WITH CHECK (
    current_setting('app.platform_actor', true) = 'system'
    AND "status" = 'QUOTED'
  );

-- b) Suspending, reinstating and changing a business's capabilities is Propanet's
--    call (rule 8: the account record is Propanet's), but `businesses` gave staff
--    SELECT only. Row-level like products.platform_listing: the policy cannot narrow
--    columns, so PlatformOversightService.updateBusinessStanding writes only
--    status/canBuy/canSell, and every such write is audited.
DROP POLICY IF EXISTS platform_standing ON "businesses";
CREATE POLICY platform_standing ON "businesses"
  FOR UPDATE
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');
