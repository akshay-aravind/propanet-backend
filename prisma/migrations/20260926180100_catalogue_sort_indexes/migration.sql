-- Indexes for the storefront's non-default sort orders.
--
-- The catalogue offers four sorts: newest (indexed by 20260926150000), price low to
-- high, price high to low, and name A to Z. The last three had no index, so every
-- page read and top-N sorted every listed product. Measured against 800k listed
-- products, as propanet_app with RLS in force (see docs/scalability.md):
--
--   price, all categories        527 ms → 0.4 ms   products (listed, price, id)
--   price desc, all categories      —   → 1.5 ms   same index, scanned backwards
--   price, one category          360 ms → 0.4 ms   products (listed, category, price, id)
--   name, all categories         235 ms → index    products (listed, name, id)
--   name, one category              —   → index    products (listed, category, name, id)
--
-- Both shapes are needed. With only (listed, price, id), the planner walked the whole
-- price index filtering for one category — 216 ms, slower than having no index.
--
-- `listed = true` is an equality on a boolean, which is LEAKPROOF, so these are
-- usable behind the marketplace RLS policy (unlike ILIKE; see the earlier migration).
-- `id` is the tie-breaker every list orders by.
--
-- Cost: four more indexes to maintain on products. Stock decrements (the hot write,
-- on every order confirmation) touch no indexed column and stay HOT-eligible; price
-- and name edits are rare.
--
-- On a large live table, build each by hand first with
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS <same name> ON …
-- and this migration becomes a no-op for the ones already built.
CREATE INDEX IF NOT EXISTS "products_listed_price_id_idx" ON "products"("listed", "price", "id");
CREATE INDEX IF NOT EXISTS "products_listed_category_price_id_idx" ON "products"("listed", "category", "price", "id");
CREATE INDEX IF NOT EXISTS "products_listed_name_id_idx" ON "products"("listed", "name", "id");
CREATE INDEX IF NOT EXISTS "products_listed_category_name_id_idx" ON "products"("listed", "category", "name", "id");
