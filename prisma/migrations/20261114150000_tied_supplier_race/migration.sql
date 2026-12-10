-- Tied suppliers race for a share.
--
-- When more than one supplier offers a product at the same lowest cost and each can
-- supply the whole share, every one of them is sent a purchase order for it at once;
-- the first to confirm keeps it and the others are cancelled in that confirmation's
-- transaction. The purchase orders of one race share a `competition_id`. Null on
-- every existing purchase order: nothing already issued is raced.
--
-- Nullable column with no default, and an index created on a column that is all
-- NULL: both fast on a large purchase_orders table.

ALTER TABLE "purchase_orders" ADD COLUMN "competition_id" TEXT;

CREATE INDEX "purchase_orders_competition_id_idx" ON "purchase_orders"("competition_id");
