-- CreateTable
CREATE TABLE "order_reviews" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "buyer_business_id" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "issues" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "comment" TEXT,
    "created_by_user_id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "order_reviews_order_id_key" ON "order_reviews"("order_id");

-- CreateIndex
CREATE INDEX "order_reviews_buyer_business_id_createdAt_idx" ON "order_reviews"("buyer_business_id", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "order_reviews_rating_createdAt_idx" ON "order_reviews"("rating", "createdAt" DESC);

-- AddForeignKey
ALTER TABLE "order_reviews" ADD CONSTRAINT "order_reviews_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A rating is 1 to 5.
ALTER TABLE "order_reviews" ADD CONSTRAINT "order_reviews_rating_check" CHECK ("rating" BETWEEN 1 AND 5);

-- RLS (canonical: prisma/security/rls.sql)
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
DROP POLICY IF EXISTS platform_read ON "procurement_list_items";
CREATE POLICY platform_read ON "procurement_list_items"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');
DROP POLICY IF EXISTS platform_read ON "cart_items";
CREATE POLICY platform_read ON "cart_items"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');
