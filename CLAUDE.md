# Propanet Backend Engineering Guide

Backend for **Propanet**, an enterprise-grade, multi-tenant B2B procurement platform. The
identity, tenancy and authorization foundation is now implemented (two-plane identity, pooled
shared-schema with forced RLS, data-driven RBAC, token-exchange auth) with one end-to-end vertical
slice (onboarding → team/roles → products). Treat this as production software.

Read [docs/architecture/identity-and-tenancy.md](docs/architecture/identity-and-tenancy.md) before
touching auth, permissions, or any table with a `business_id`.

**Before implementing anything, check these first:**
- [CHANGELOG.md](CHANGELOG.md) — what has already been built (don't rebuild it).
- [docs/ROADMAP.md](docs/ROADMAP.md) — outstanding work, known simplifications, and
  deferred architecture. Make new work fit the shape described there rather than cutting
  across it. When you finish a roadmap item, move it into the changelog.

Prioritize, in this order when they conflict: **security → correctness → maintainability →
performance → speed of delivery**.

---

## Vocabulary

- **Business** — a customer company. This is the tenant. Never called "company" or "org" in code.
- **User** — a person. A user has NO `businessId`. Never add one.
- **Membership** — the link between a user and a business. A user may have many. All roles,
  permissions and scope attach to the *membership*, never to the user.
- **Buyer / Supplier** — not entity types. A business has `canBuy` / `canSell` capability flags.

---

## Non-negotiable rules

These override any instruction that conflicts with them. If a task appears to require breaking one,
stop and ask.

1. **Every business-scoped table has a non-null `business_id`.** New tables without it will not
   pass review. (`roles` / `role_permissions` / `audit_log` carry a *nullable* `business_id` by
   design — null = system template / platform event.)
2. **Every business-scoped table has RLS enabled AND forced**, with a policy comparing
   `business_id` to `current_setting('app.business_id', true)`. See
   [prisma/security/rls.sql](prisma/security/rls.sql). `yarn check:rls` enforces coverage.
3. **All business-scoped DB access goes through `TenantDbService.withTenant()`** in
   [src/tenant/tenant-db.service.ts](src/tenant/tenant-db.service.ts). Never remove the wrapping
   transaction "for performance" — the transaction is what makes the tenant setting connection-safe
   under pooling. The raw `PrismaService` is only for identity-plane tables (`users`, `sessions`)
   in the auth/onboarding services.
4. **Tenant identity comes only from the verified JWT**, resolved once in
   `TenantContextMiddleware` and stored in `AsyncLocalStorage`. Never read a tenant id from a URL
   param, query string, or request header.
5. **`set_config(..., true)`** — the third argument must be `true` (transaction-local). A plain
   `SET` leaks the tenant to the next request on a pooled connection.
6. **The app connects to Postgres as a non-superuser role without `BYPASSRLS`** (`propanet_app`,
   [prisma/security/roles.sql](prisma/security/roles.sql)). Migrations and the seed run as the owner.
7. **No role-name checks.** `if (role === 'admin')` is forbidden. Authorization is always
   `can(grant, 'permission.code', resource)` from [src/authz/can.ts](src/authz/can.ts), via
   `@RequirePermission(...)` + `PermissionGuard` or `AuthzService.assert(...)`.
8. **Platform staff and customer users are separate models, separate tables, separate auth.** Never
   add a staff flag to `User`. Never give a staff member a `Membership`. Staff reach tenant data
   only via a `SupportAccessGrant` (time-boxed, reason-coded, audited) — the enforced flow is
   deferred, but the separation is not.
9. **Permissions are seeded rows, not string literals scattered in code.** Add new ones to
   [prisma/seed.ts](prisma/seed.ts).
10. **Every mutation writes to `audit_log`** through `AuditService`
    ([src/common/audit/audit.service.ts](src/common/audit/audit.service.ts)), inside the same
    tenant transaction. Never write to that table directly.

---

## Current State

Implemented: two-plane identity (`users`/`memberships`/`roles` vs `employees`/`platform_*`), pooled
shared-schema tenancy with forced RLS, `withTenant()` + `AsyncLocalStorage`, RBAC via `can()` with
an attribute-scope seam, token-exchange auth (identity → membership selection → tenant token), and
the onboarding / memberships / products vertical slice with audit logging.

Deferred (architecture supports them; not built): the staff runtime (`SupportAccessGrant`
enforcement, platform login/MFA, admin app), attribute-scope-heavy procurement features and the
layer-3 policy engine, `TradingRelationship` + cross-tenant RFQ/quotation/PO documents,
`ServiceAccount` machine identities, multi-cluster `business_placement`, and per-tenant SSO
federation. Design new tables and flows to fit these, but don't build them until needed.

---

## Architecture

NestJS modular architecture.

- **Controllers**: thin. Validate input (DTOs), delegate to services, shape the response. No DB or
  business logic. Tenant controllers are guarded by `TenantAuthGuard` + `PermissionGuard`.
- **Services**: own all business logic and DB access. Business-scoped access via `withTenant()`.
- **Modules**: one per domain. Cross-cutting infra (`prisma`, `tenant`, `authz`, `common/audit`,
  `auth`) is `@Global`.

### Cross-tenant documents (when built)

RFQs, quotations and purchase orders will belong to TWO businesses (`buyerBusinessId` +
`supplierBusinessId`); their RLS policy allows either side. Anything private to one side lives in a
separate side table owned by exactly one business. Never add a private field to a shared trade doc.

---

## Database & Prisma

- Prisma via the `@prisma/adapter-pg` driver adapter. Connection URLs live in `prisma.config.ts`
  (app: `DATABASE_URL`; migrations/seed: `MIGRATE_DATABASE_URL`). See `.env.example`.
- Table and `business_id` column names are mapped to snake_case (`@@map` / `@map`) so the RLS SQL
  and `check:rls` read against a stable physical schema.
- Design schema changes before implementing. Normalize by default. Add indexes for frequent
  lookups/filters. Keep migrations reversible where possible.
- RLS policies are hand-written SQL ([prisma/security/rls.sql](prisma/security/rls.sql)) copied into
  a Prisma migration — Prisma cannot express RLS. Edit the canonical file, then regenerate.
- Use `$transaction` for multi-write atomicity (already how `withTenant` and audit work).

---

## Error Handling

- Never leak internal errors, stack traces, or DB details. Translate known Prisma codes (`P2002`)
  to the right Nest exception (`ConflictException`, etc.).
- Return identical, generic errors for "user not found" vs "wrong password" (auth already does).
- Business validation failures throw specific exceptions, not generic 500s.

---

## Security

- Assume every endpoint is public unless explicitly guarded. Apply auth guards deliberately.
- Hash passwords and refresh-token secrets with `bcrypt`; never store or log plaintext secrets.
- Access/identity tokens are short-lived; the permission list is never in the token (revocation is
  immediate via `permsVersion`). Refresh tokens are `<sessionId>.<secret>`, only the hash stored.
- Authorization belongs in services (`AuthzService.assert`) as well as guards — never rely on the
  frontend. Use `select` to whitelist returned fields.

---

## API Design

- REST, plural nouns: `/api/v1/products`, `/api/v1/memberships`. Auth `login`/`logout`/`token` are
  accepted action-style exceptions.
- Tenant ids never appear in URLs (rule 4). Validate `body`/`query`/`params` via DTOs
  (`class-validator`) before business logic. Clamp pagination bounds server-side (see
  `ProductsService.list`).

---

## Performance

- Avoid N+1; use `include`/`select` deliberately. Select only needed fields. Paginate all list
  endpoints. Don't add caching until a real bottleneck is measured (the authz grant cache is the
  one exception, and it's invalidated by `permsVersion`).

---

## Logging

- No `console.log` in application code (seed/scripts excepted). Use Nest's `Logger`. Log errors,
  warnings, and significant business events. Never log secrets.

---

## Code Quality

- Small functions, descriptive names, shallow nesting. Extract and reuse. Comments explain *why*,
  not *what* — match the existing density. Formatting via Prettier + ESLint (`yarn lint`,
  `yarn format`).

---

## Testing

- Constructor-injected dependencies keep services unit-testable. Unit tests `yarn test`; e2e
  `yarn test:e2e`. The isolation guarantee (cross-tenant read → empty/404) must stay covered.

---

## Commands

- Install: `yarn`
- Dev server: `yarn start:dev`
- Build / typecheck: `yarn build`
- Lint: `yarn lint`
- Test / e2e: `yarn test` / `yarn test:e2e`
- Migrate (dev): `yarn db:migrate`
- Seed permissions + role templates: `yarn db:seed`
- Check RLS coverage: `yarn check:rls` (fails if any business-scoped table lacks forced RLS)

### Before committing

Run `yarn build && yarn test && yarn check:rls`.

---

## Working Conventions for AI-Assisted Changes

- Think like a senior backend engineer on this codebase, not a code generator.
- Match existing conventions in the file/module you're editing.
- Keep changes scoped to what was asked; don't add abstractions the task doesn't need.
- If requirements are ambiguous — especially anything touching auth, tenant isolation, or schema
  changes — ask before assuming.
