-- One document's audit history — the staff audit feed filtered by resource id
-- (GET /platform/v1/audit?resourceId=…), shown on every staff order, quote and
-- purchase-order screen. audit_log is the fastest-growing table on the platform
-- (docs/architecture-review.md §10); without this the lookup walks all of it.
--
-- On a large live table, build it CONCURRENTLY by hand first (outside a
-- transaction), and this migration becomes a no-op:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS "audit_log_resource_id_createdAt_idx"
--     ON "audit_log"("resource_id", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "audit_log_resource_id_createdAt_idx" ON "audit_log"("resource_id", "createdAt" DESC);
