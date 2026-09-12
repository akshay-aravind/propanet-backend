-- ─────────────────────────────────────────────────────────────────────────────
-- Propanet — Row-Level Security (the second, independent isolation lock)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- This is the canonical source for Propanet's RLS policies. It is copied verbatim
-- into a Prisma migration (prisma/migrations/*_rls_policies/migration.sql) so that
-- schema history and policies deploy together. Editing policy? Edit here, then
-- regenerate the migration.
--
-- Model (see docs/architecture/identity-and-tenancy.md):
--   * The app connects as a NON-SUPERUSER role WITHOUT BYPASSRLS.
--   * Every business-scoped table has RLS ENABLED and FORCED. FORCE makes the policy
--     apply even to the table owner, so a mistaken owner-connection can't leak either.
--   * The active tenant is a transaction-local GUC: app.business_id, set by withTenant()
--     via set_config('app.business_id', <id>, true). current_setting(..., true) returns
--     NULL when unset, so an unscoped connection matches no rows — it FAILS CLOSED.
--
-- Statements are idempotent (IF EXISTS / DROP POLICY IF EXISTS) so the migration is
-- safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

-- Helper expression used throughout:
--   current_setting('app.business_id', true)::uuid
-- NOTE: business ids are cuids (text), not uuids, so we compare as text. Keep the
-- cast out and compare text-to-text.

-- ── businesses ──────────────────────────────────────────────────────────────
-- The tenant root. A business row is visible only within its own tenant context,
-- keyed on the primary key (this table has no business_id column). Onboarding sets
-- app.business_id to the new id inside the creating transaction, so the INSERT's
-- WITH CHECK passes.
ALTER TABLE "businesses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "businesses" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "businesses";
CREATE POLICY tenant_isolation ON "businesses"
  USING ("id" = current_setting('app.business_id', true))
  WITH CHECK ("id" = current_setting('app.business_id', true));

-- ── memberships ─────────────────────────────────────────────────────────────
-- Two read paths: the active tenant sees all its memberships, AND a user sees their
-- OWN memberships across every business (needed for membership listing / token
-- exchange, which run under app.user_id before any business is chosen). Writes still
-- require a business context — a user cannot self-insert into a business.
ALTER TABLE "memberships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "memberships" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "memberships";
CREATE POLICY tenant_isolation ON "memberships"
  USING (
    "business_id" = current_setting('app.business_id', true)
    OR "user_id" = current_setting('app.user_id', true)
  )
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── membership_roles ────────────────────────────────────────────────────────
ALTER TABLE "membership_roles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "membership_roles" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "membership_roles";
CREATE POLICY tenant_isolation ON "membership_roles"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── roles ───────────────────────────────────────────────────────────────────
-- Nullable business_id: NULL = system template, readable by every tenant but
-- writable by none of them (WITH CHECK forbids creating a NULL-business row; only
-- the seed, run as owner, creates templates).
ALTER TABLE "roles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "roles";
CREATE POLICY tenant_isolation ON "roles"
  USING (
    "business_id" IS NULL
    OR "business_id" = current_setting('app.business_id', true)
  )
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── role_permissions ────────────────────────────────────────────────────────
-- Mirrors roles: template rows (NULL) are world-readable, tenant rows are scoped.
ALTER TABLE "role_permissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "role_permissions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "role_permissions";
CREATE POLICY tenant_isolation ON "role_permissions"
  USING (
    "business_id" IS NULL
    OR "business_id" = current_setting('app.business_id', true)
  )
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── products ────────────────────────────────────────────────────────────────
ALTER TABLE "products" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "products" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "products";
CREATE POLICY tenant_isolation ON "products"
  USING ("business_id" = current_setting('app.business_id', true))
  WITH CHECK ("business_id" = current_setting('app.business_id', true));

-- ── audit_log ───────────────────────────────────────────────────────────────
-- Nullable business_id (platform/system events have none). A tenant sees only its
-- own rows; NULL-business rows are invisible to tenants (NULL never equals the GUC).
-- Append-only: no UPDATE/DELETE policy is created, so those are denied by default.
ALTER TABLE "audit_log" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_log" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "audit_log";
CREATE POLICY tenant_select ON "audit_log"
  FOR SELECT
  USING ("business_id" = current_setting('app.business_id', true));
DROP POLICY IF EXISTS tenant_insert ON "audit_log";
CREATE POLICY tenant_insert ON "audit_log"
  FOR INSERT
  WITH CHECK ("business_id" = current_setting('app.business_id', true));
