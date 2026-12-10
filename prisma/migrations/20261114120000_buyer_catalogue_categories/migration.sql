-- Buyers restricted to catalogue categories.
--
-- Propanet may limit a buying business to some of the catalogue's categories: its
-- storefront, product pages, basket, saved list, checkout and requests then admit
-- only products in those categories. An empty list (the default, and every existing
-- business) means the whole catalogue, so nothing changes until staff set one.
--
-- Matched exactly against catalog_products.category. No RLS change: businesses is
-- already tenant-readable for the business's own row, and the restriction is applied
-- in the service layer (src/catalog/buyer-scope.ts).
--
-- Adding a column with a constant default is metadata-only in Postgres 11+, so this is
-- instant on a large businesses table.
ALTER TABLE "businesses"
  ADD COLUMN "catalog_categories" TEXT[] DEFAULT ARRAY[]::TEXT[];
