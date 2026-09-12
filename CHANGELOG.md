# Changelog

All notable changes to the Propanet backend are recorded here. Format follows
[Keep a Changelog](https://keepachangelog.com/); dates are ISO-8601.

For work **not yet done** — outstanding verification and deferred architecture —
see [docs/ROADMAP.md](docs/ROADMAP.md).

---

## [Unreleased]

### Supplier catalog fields + SPA integration surface — 2026-07-11

Extends the product vertical slice so a seller can own full product listings, and opens the
API to the web SPA. Enables Feature 1 (supplier catalog) of the frontend integration.

#### Added

- **Product catalogue fields** ([prisma/schema.prisma](prisma/schema.prisma)) — `sku`, `category`,
  `description?`, and `images String[]` on `Product`, plus a `@@unique([businessId, sku])`
  constraint (SKU unique within a business). DTOs
  ([src/products/dto](src/products/dto)) validate the new fields; the service selects/writes them,
  and translates the SKU-uniqueness `P2002` to a `ConflictException` (409, never a 500).
  **A migration must be generated/applied against a live DB** (`yarn prisma migrate dev --name
  product_catalog_fields`) — none could run in this environment.
- **CORS** ([src/main.ts](src/main.ts), [src/config/configuration.ts](src/config/configuration.ts))
  — explicit origin allow-list from `CORS_ORIGINS` (default `http://localhost:5173`, the Vite dev
  server). Bearer-token auth, so credentialed cookies are not enabled.
- **Capability flags in the memberships response** — `GET /auth/memberships` now returns
  `business.canBuy` / `business.canSell` so the SPA can route a user to the buyer vs. seller
  workspace after token exchange. Capabilities only; authority is unchanged (RBAC).

#### Fixed

- **`prisma/security/roles.sql` never created the app role** — `:'app_password'` sat inside a
  dollar-quoted `DO $$ … $$` block, where psql does not interpolate variables, so provisioning
  failed with a syntax error (and every dependent `GRANT` then errored "role does not exist"). The
  password is now applied by a top-level `ALTER ROLE`. First surfaced running the (previously
  never-executed) provisioning step against a live DB.

### Identity, tenancy & authorization rebuild — 2026-07-11

Rebuilt the single-tenant stub into the enterprise multi-tenant foundation plus one
end-to-end vertical slice (onboarding → team/roles → products). Design reference:
[docs/architecture/identity-and-tenancy.md](docs/architecture/identity-and-tenancy.md).

#### Added

- **Two-plane schema** ([prisma/schema.prisma](prisma/schema.prisma)) — tenant plane
  (`users`, `businesses`, `memberships`, `roles`, `permissions`, `role_permissions`,
  `membership_roles`, `sessions`) and platform plane (`employees`, `platform_roles`,
  `platform_permissions`, `platform_role_permissions`, `employee_roles`,
  `support_access_grants`), plus `audit_log` and tenant-scoped `products`. `User` has
  no `businessId`; physical names mapped to snake_case for stable RLS.
- **Row-level security** — canonical policies in
  [prisma/security/rls.sql](prisma/security/rls.sql) (forced RLS on every
  business-scoped table; `app.business_id` / `app.user_id` GUCs; fails closed), the
  non-superuser app role in [prisma/security/roles.sql](prisma/security/roles.sql),
  and a coverage gate [scripts/check-rls.ts](scripts/check-rls.ts) (`yarn check:rls`).
- **Tenant context & DB access** ([src/tenant](src/tenant)) — `TenantContextService`
  over Node `AsyncLocalStorage`; `TenantDbService.withTenant()` / `runWithBusiness()` /
  `runAsUser()` wrapping a transaction that sets the tenant GUC.
- **Authorization** ([src/authz](src/authz)) — single `can(grant, code, resource?)`
  call site with an attribute-scope seam, per-membership grant cache invalidated by
  `permsVersion`, `@RequirePermission` decorator + `PermissionGuard`.
- **Token-exchange auth** ([src/auth](src/auth)) — `register` / `login` →
  identity token (+ rotating hashed refresh in `sessions`) → `GET /auth/memberships`
  → `POST /auth/token` (tenant access token) → `TenantContextMiddleware` that
  re-checks the membership and `permsVersion` live on every request. Identity, tenant
  and platform guards.
- **Vertical slice** — onboarding ([src/businesses](src/businesses)) creating a
  business + Owner membership atomically; team management
  ([src/memberships](src/memberships)) with add-member and role assignment (bumps
  `permsVersion`); tenant-scoped product CRUD ([src/products](src/products)).
- **Audit** ([src/common/audit](src/common/audit)) — single `AuditService` writer;
  every mutation logs inside the same tenant transaction.
- **Config & hardening** — typed env with fail-fast validation
  ([src/config](src/config)); global `ValidationPipe` (whitelist + transform),
  `helmet`, and registered `ThrottlerModule` in [src/main.ts](src/main.ts) /
  [src/app.module.ts](src/app.module.ts).
- **Seed** ([prisma/seed.ts](prisma/seed.ts)) — permission catalogue + system role
  templates (Owner, Admin, Procurement Manager, Finance, Warehouse, Staff).
- **Tests** — unit coverage for `can()` and the grant cache
  ([src/authz/*.spec.ts](src/authz)); isolation + RBAC e2e
  ([test/isolation.e2e-spec.ts](test/isolation.e2e-spec.ts)).
- **Dependencies** — `class-transformer`, `helmet`.
- **Docs** — new [docs/architecture/identity-and-tenancy.md](docs/architecture/identity-and-tenancy.md),
  `.env.example`, and this changelog + [docs/ROADMAP.md](docs/ROADMAP.md).

#### Changed

- **Defense in depth**: tenant reads carry an explicit `businessId` filter *and* rely
  on RLS as the backstop, so neither an app-layer omission nor a role misconfiguration
  alone can leak across tenants (products, memberships, authz grant resolution).
- Migration history reset to `20260711120000_init_identity_tenancy` +
  `20260711120100_rls_policies`.
- `prisma.config.ts` migrations now use `MIGRATE_DATABASE_URL` (owner) with fallback
  to `DATABASE_URL`.
- `CLAUDE.md` rewritten to reflect the implemented architecture and its rules.

#### Removed

- The global `src/users` module (unscoped `GET /users` listed all users across
  tenants). Its responsibilities moved to `POST /auth/register` (identity) and
  `POST /api/v1/memberships` (team). The four obsolete `User`/`Product`-shape
  migrations were replaced by the reset above.

#### Fixed

- Auth referenced non-existent columns (`refreshToken`, `name`) that would throw at
  runtime — replaced by the `sessions`-backed refresh flow.
- `CreateUserDto` had no `class-validator` decorators; `GET /users` read the request
  body instead of query params; a stray `console.log` sat in the users controller.
- Global `ValidationPipe` and the throttler guard were never registered despite being
  intended/installed.

#### Security

- App must connect as the non-superuser `propanet_app` role (no `BYPASSRLS`);
  migrations/seed run as the owner. Passwords and refresh-token secrets are bcrypt
  hashed; refresh tokens are `<sessionId>.<secret>` with only the hash stored. Tokens
  are short-lived and never carry the permission list (revocation is immediate).
