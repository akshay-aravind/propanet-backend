-- ─────────────────────────────────────────────────────────────────────────────
-- Propanet — application database role (one-time DBA setup, NOT a Prisma migration)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Run ONCE by a superuser / role admin, per environment. This is intentionally kept
-- out of `prisma migrate` because it (a) needs elevated privilege and (b) sets a
-- credential that must not live in migration history.
--
--   psql "$OWNER_DATABASE_URL" \
--        -v app_password="$(openssl rand -hex 24)" \
--        -v dbname=propanet_db \
--        -f prisma/security/roles.sql
--
-- Why a dedicated role: RLS is bypassed by superusers and by any role with
-- BYPASSRLS. The app MUST connect as a role that has neither, so that FORCE RLS is
-- actually in force. Migrations continue to run as the owner role.
--
-- After running this, point the app's DATABASE_URL at propanet_app and keep the
-- owner URL as MIGRATE_DATABASE_URL (see prisma.config.ts / .env.example).
-- ─────────────────────────────────────────────────────────────────────────────

-- The application role: can log in, is NOT a superuser, does NOT have BYPASSRLS,
-- and cannot create databases or roles.
--
-- NOTE: psql does not interpolate :variables inside a dollar-quoted ($$) block, so the
-- password is NOT set here — it is applied by the top-level ALTER ROLE just below,
-- where :'app_password' is substituted correctly. Keep it that way.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'propanet_app') THEN
    CREATE ROLE propanet_app LOGIN
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Set (or rotate) the password as a top-level statement so :'app_password' interpolates.
ALTER ROLE propanet_app PASSWORD :'app_password';

-- Connect + schema usage.
GRANT CONNECT ON DATABASE :"dbname" TO propanet_app;
GRANT USAGE ON SCHEMA public TO propanet_app;

-- Data access only — never DDL. The app reads/writes rows; the owner owns the tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO propanet_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO propanet_app;

-- Same grants for tables/sequences created by future migrations (run as owner).
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO propanet_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO propanet_app;
