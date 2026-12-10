-- List-ordering indexes for the marketplace and order lists.
--
-- Every list endpoint orders newest-first and returns one page. Without an index in
-- that order Postgres reads and sorts every candidate row to keep the first 24.
-- Measured against 1M products and 1M orders, as propanet_app with RLS in force
-- (see docs/scalability.md for the plans):
--
--   storefront, newest           667 ms → 3 ms     products (listed, createdAt DESC)
--   storefront, one category     319 ms → 3 ms     products (listed, category, createdAt DESC)
--   staff catalogue              202 ms → <1 ms    products (createdAt DESC)
--   buyer with 100k orders       767 ms → <1 ms    orders   (buyer_business_id, createdAt DESC)
--   supplier incoming orders     4 ms → <1 ms      orders   (supplier_business_id, createdAt DESC)
--   staff order list, all        249 ms → <1 ms    orders   (createdAt DESC)
--
-- Deliberately NOT here: trigram (pg_trgm) or full-text indexes for search. Under
-- forced RLS, Postgres only uses a predicate as an index condition when its operator
-- is LEAKPROOF, and ILIKE / LIKE / @@ are not — the index is never chosen for an app
-- query. It would cost every write and serve no read. See docs/scalability.md.
--
-- Operational note: plain CREATE INDEX blocks writes to the table while it builds
-- (Prisma runs each migration in a transaction, which rules out CONCURRENTLY). On an
-- empty or small table that is instant. On a large live table, build each index by
-- hand first with CREATE INDEX CONCURRENTLY IF NOT EXISTS <same name>, then deploy —
-- the IF NOT EXISTS below makes this migration a no-op for indexes already built.

-- Replacement first, so the category facet is never without an index.
CREATE INDEX IF NOT EXISTS "products_listed_category_createdAt_idx" ON "products"("listed", "category", "createdAt" DESC);
DROP INDEX IF EXISTS "products_listed_category_idx";

CREATE INDEX IF NOT EXISTS "products_listed_createdAt_idx" ON "products"("listed", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "products_createdAt_idx" ON "products"("createdAt" DESC);

CREATE INDEX IF NOT EXISTS "orders_buyer_business_id_createdAt_idx" ON "orders"("buyer_business_id", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "orders_supplier_business_id_createdAt_idx" ON "orders"("supplier_business_id", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "orders_createdAt_idx" ON "orders"("createdAt" DESC);
