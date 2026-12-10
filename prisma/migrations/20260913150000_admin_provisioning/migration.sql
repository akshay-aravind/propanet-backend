-- Propanet — admin-only provisioning.
--
-- Propanet is a closed marketplace: accounts are provisioned by staff, never
-- self-served. This migration adds what that needs:
--   * `users.name`        — staff enter a person's name when they create the login.
--   * `access_requests`   — the public contact form's landing table, with its own
--                           RLS policies (public INSERT, staff-only read/triage).
--   * staff SELECT on `roles` and `membership_roles` — the admin console lists who
--                           can act for a business AND as what, and the second half
--                           of that was unreachable from the platform plane.
--
-- Every policy below is copied verbatim from prisma/security/rls.sql, the canonical
-- source — edit there, then regenerate.

-- CreateEnum
CREATE TYPE "AccessInterest" AS ENUM ('BUY', 'SELL', 'BOTH');

-- CreateEnum
CREATE TYPE "AccessRequestStatus" AS ENUM ('NEW', 'CONTACTED', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "name" TEXT;

-- CreateTable
CREATE TABLE "access_requests" (
    "id" TEXT NOT NULL,
    "company_name" TEXT NOT NULL,
    "contact_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "country" TEXT,
    "interest" "AccessInterest" NOT NULL DEFAULT 'BUY',
    "message" TEXT,
    "status" "AccessRequestStatus" NOT NULL DEFAULT 'NEW',
    "staff_notes" TEXT,
    "handled_by" TEXT,
    "handled_at" TIMESTAMP(3),
    "onboarded_business_id" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "access_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "access_requests_status_createdAt_idx" ON "access_requests"("status", "createdAt");

-- ─────────────────────────────────────────────────────────────────────────────
-- Row-level security — copied from prisma/security/rls.sql (the canonical source).
-- ─────────────────────────────────────────────────────────────────────────────

-- Anybody may INSERT (the contact form is unauthenticated, so the request arrives
-- with no GUC set at all); only staff may read one back or move it through triage.
-- A tenant context therefore cannot enumerate who else has asked to join.
ALTER TABLE "access_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "access_requests" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS public_submit ON "access_requests";
CREATE POLICY public_submit ON "access_requests"
  FOR INSERT
  WITH CHECK (true);
DROP POLICY IF EXISTS platform_manage ON "access_requests";
CREATE POLICY platform_manage ON "access_requests"
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '')
  WITH CHECK (coalesce(current_setting('app.platform_actor', true), '') <> '');

-- ── roles / membership_roles: staff SELECT ──────────────────────────────────
-- "Who can act for this business, and as what" is one question; the platform plane
-- could answer only the first half, because membership_roles had no staff policy and
-- the roles table admitted only NULL-business templates. Writes are untouched — the
-- tenant_isolation WITH CHECK still demands a business scope, which on the staff plane
-- only withProvisioning() sets.
DROP POLICY IF EXISTS platform_read ON "membership_roles";
CREATE POLICY platform_read ON "membership_roles"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');

DROP POLICY IF EXISTS platform_read ON "roles";
CREATE POLICY platform_read ON "roles"
  FOR SELECT
  USING (coalesce(current_setting('app.platform_actor', true), '') <> '');
