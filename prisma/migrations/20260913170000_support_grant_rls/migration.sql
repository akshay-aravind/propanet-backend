-- Propanet — row-level security for support_access_grants.
--
-- The table carries a business_id and so must be protected like any other
-- business-scoped table; check:rls failed on it the first time it was run against a
-- live database. Copied verbatim from prisma/security/rls.sql (the canonical source).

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
