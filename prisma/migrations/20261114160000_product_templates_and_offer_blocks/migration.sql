-- Product templates, and Propanet blocking a supplier's offer.
--
-- 1. Every catalogue product is a template: besides its name, category and unit, the
--    brand, pack size, barcode (GTIN) and an ordered list of specifications. A
--    supplier's product request carries the same identifying fields, so staff can
--    tell whether it is a product Propanet already sells — a matching barcode first.
--
-- 2. Staff may block a supplier's offer: it stops being sourced, whatever the
--    supplier does, until Propanet unblocks it, and the supplier sees the reason.
--    Like `listed`, this is Propanet's decision on its own sourcing (CLAUDE.md rule 8),
--    not an edit of the supplier's terms.
--
-- All columns are nullable with no default: metadata-only on large tables.

ALTER TABLE "catalog_products" ADD COLUMN     "brand" TEXT,
ADD COLUMN     "gtin" TEXT,
ADD COLUMN     "pack_size" TEXT,
ADD COLUMN     "specifications" JSONB;

ALTER TABLE "product_requests" ADD COLUMN     "brand" TEXT,
ADD COLUMN     "gtin" TEXT,
ADD COLUMN     "pack_size" TEXT;

ALTER TABLE "products" ADD COLUMN     "blocked_at" TIMESTAMP(3),
ADD COLUMN     "blocked_by" TEXT,
ADD COLUMN     "blocked_reason" TEXT;

CREATE INDEX "catalog_products_gtin_idx" ON "catalog_products"("gtin");
