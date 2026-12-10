-- Orders placed before Propanet became the merchant of record carry what the buyer
-- was shown at the time: the supplier's own product codes, and notes naming a
-- supplier's quotation. Under the merchant-of-record rules a buyer never sees a
-- supplier code or quotation, so the codes and system notes on those snapshots are
-- replaced with Propanet's own. Amounts, quantities and names are untouched: this
-- is presentation of the same purchase, not a change to it.
--
-- The buyer order serializer also returns only Propanet-format codes, which covers
-- legacy lines with no catalogue product (a product that was not listed when the
-- catalogue was created); this migration fixes the ones that can be mapped.
--
-- Safe to re-run: every statement only matches rows still carrying a legacy value.

-- A line that names a catalogue product shows that product's Propanet code.
UPDATE "order_lines" l
SET "sku" = c."sku"
FROM "catalog_products" c
WHERE l."catalog_product_id" = c."id"
  AND l."sku" <> c."sku";

-- A line priced from a supplier's quotation under the old model carried the
-- quotation's reference as its code. Use the buyer's own request instead (or the
-- order's reference, for a line with no request behind it).
UPDATE "order_lines" l
SET "sku" = COALESCE(r."reference", o."reference")
FROM "orders" o
LEFT JOIN "rfqs" r ON r."id" = o."rfq_id"
WHERE l."order_id" = o."id"
  AND l."sku" LIKE 'QUO-%';

-- System notes written by the old routing and quotation flows.
UPDATE "order_events"
SET "note" = 'Accepted by Propanet'
WHERE "note" = 'Routed to a supplier';

UPDATE "order_events"
SET "note" = 'Placed from a quote'
WHERE "note" LIKE 'Raised from quotation QUO-%';
