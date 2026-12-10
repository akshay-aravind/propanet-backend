# Propanet Backend Engineering Guide

Backend for **Propanet**, an enterprise-grade, multi-tenant B2B procurement platform. The
identity, tenancy and authorization foundation is now implemented (two-plane identity, pooled
shared-schema with forced RLS, data-driven RBAC, token-exchange auth) with one end-to-end vertical
slice (staff onboarding → team/roles → products). Treat this as production software.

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

1. **Every business-scoped table has a non-null `business_id`, owned by ONE side.** Buyer-owned
   (requests, Propanet's quotes, orders, invoices, order reviews) and supplier-owned (offers, quotations,
   purchase orders, payables) documents are single-tenant; Propanet's own records (the catalogue,
   sourcing, quote sourcing, background work) are platform-owned. The one sanctioned two-party
   table is `rfq_invitations` (`buyer_business_id` + `supplier_business_id`). The classes are
   declared in [scripts/check-rls.ts](scripts/check-rls.ts), which fails the build if a buyer-owned
   table gains a `supplier_business_id` or a declared table loses its columns. Any other new table
   without `business_id` will not pass review. (`roles` / `role_permissions` / `audit_log` carry
   a *nullable* `business_id` by design — null = system template / platform event.)
2. **Every business-scoped table has RLS enabled AND forced**, with a policy comparing
   `business_id` to `current_setting('app.business_id', true)` — or, for a two-party document,
   admitting EITHER party. See [prisma/security/rls.sql](prisma/security/rls.sql).
   `yarn check:rls` enforces coverage.
3. **All business-scoped DB access goes through `TenantDbService.withTenant()`** in
   [src/tenant/tenant-db.service.ts](src/tenant/tenant-db.service.ts), and all STAFF access
   through [src/tenant/platform-db.service.ts](src/tenant/platform-db.service.ts). Never remove
   the wrapping transaction "for performance" — the transaction is what makes the GUC
   connection-safe under pooling. The raw `PrismaService` is only for identity-plane tables
   (`users`, `sessions`, `employees`) in the auth services and the health probe.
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
   add a staff flag to `User`. Never give a staff member a `Membership`. Staff hold cross-tenant
   **read** by policy; every staff **write** into a tenant's own records goes through an active
   `SupportAccessGrant` (time-boxed, ticket-coded, audited as `actor_type=employee` with
   `on_behalf_of`; write grants need a SECOND staff member's approval). The only writes exempt
   are the documents Propanet is a party to as merchant of record — orders (routing,
   cancelling), its quotes to buyers, its purchase orders to suppliers, invoices, payables,
   RFQ invitations, the offer `listed` flag, a supplier's offer created when staff approve
   its product request or assign it a catalogue product (`platform_assign`), Propanet's block on
   an offer (`blocked_at`) — Propanet's own catalogue, and **account
   provisioning** (the business, its users, their memberships and roles, via
   `withProvisioning()` — there is no self-serve signup, so the account record is Propanet's
   from the start). All of those are audited too.
9. **Permissions are seeded rows, not string literals scattered in code.** Add new ones to
   [prisma/seed.ts](prisma/seed.ts). The tenant and platform catalogues are separate; a tenant
   permission code can never satisfy a staff route.
10. **Every mutation writes to `audit_log`** through `AuditService`
    ([src/common/audit/audit.service.ts](src/common/audit/audit.service.ts)), inside the same
    tenant transaction. Never write to that table directly.
11. **Neither side learns the other.** Propanet is the merchant of record. A buyer never
    receives a supplier's id, name, product code, cost, quotation, purchase order, payable,
    margin or sourcing decision; a supplier never receives the buyer's id, order, order
    reference, Propanet's price or Propanet's quote (the delivery address is the one sanctioned
    exception). The documents are separate by design (rule 1); the *columns* are whitelisted in
    serializers that list their fields — `CATALOG_FIELDS`, `toBuyerOrder` (with
    `buyerLineCode`) in [src/orders/orders.serializer.ts](src/orders/orders.serializer.ts),
    `toBuyerQuote`, `toBuyerInvoice`, `toSupplierPurchaseOrder`, `toSupplierView`. Before adding
    a field to a tenant response, ask whether two parties comparing notes could use it to identify
    the other side.
12. **Money arithmetic lives in [src/common/money.ts](src/common/money.ts).** Never compute a
    total inline. Amounts are currently `double` — a known limitation tracked in the roadmap —
    and that module is the one place the eventual move to `Decimal` has to land.
13. **There is no self-serve signup, and no route may add one.** Propanet is a closed marketplace:
    every `Business`, every `User` and every `Membership` is created by staff through
    `PlatformProvisioningService`. The tenant plane has no endpoint that creates a business, an
    account, or a membership — `membership.add` is not in the permission catalogue at all, so the
    authority does not exist rather than merely being ungranted. The public
    `POST /access-requests` is a contact form: it records a lead and grants nothing. Passwords are
    generated, returned exactly once in the creating response, and stored only as a bcrypt hash;
    nothing anywhere reads one back.

---

## Current State

The domain is complete end to end and the SPA in `../Propanet-Web-App` is wired to all of it.

**Product model:** Propanet is the **merchant of record**. Buyers shop Propanet's catalogue
(`catalog_products`, priced by Propanet) and order from Propanet; suppliers offer products to
Propanet (`products` are offers, `price` is the cost), quote Propanet, and fulfil Propanet's
purchase orders; Propanet routes each order by issuing a purchase order (the `ASSIGNED` step),
invoices the buyer and records what it owes the supplier. Read
[../docs/commercial-model.md](../docs/commercial-model.md) and rule 11 before touching any
tenant-facing response.

**Accounts are provisioned, never self-served.** A company asks for access through the public
contact form (`POST /access-requests`); a staff member onboards it
(`POST /platform/v1/businesses`), which creates the business, its first user and that user's
Owner role in one transaction and returns a generated password once. See rule 13.

Implemented: two-plane identity, pooled shared-schema tenancy with forced RLS, `withTenant()` /
`withPlatform()` / `withSupportGrant()` / `withProvisioning()` / `systemStep()`, RBAC via `can()`
with fail-closed guards, token-exchange auth, staff-driven onboarding and user administration, the
access-request queue, read-only tenant memberships, supplier offers, Propanet's catalogue with
multi-supplier sourcing (quantity allocated cheapest first, stored price per offer, an
order's plan verified with each supplier before routing, buyer-accepted price changes —
`../docs/multi-supplier-sourcing.md`), procurement list + basket, checkout (one order per
basket), requests → supplier quotations → Propanet quotes → orders, routing with one
purchase order per supplier and supplier
fulfilment, invoices and payables with idempotent payment ledgers, a Postgres outbox with a
scheduler and sweeps, the staff runtime (catalogue, request desk, routing, purchase orders,
billing, audit trail, background work, second-approved support grants), tenant reporting, and
the operational layer (health probes, exception filter with 503s, request-id logging, graceful
shutdown, Docker, CI).

**Verified against a live database (2026-09-27).** The full migration chain, seed, `check:rls`,
the drift gate and the e2e suite (`isolation`, `trade`, `quotes`, `billing`, `staff` — sign-in,
isolation, RBAC, catalogue and sourcing, checkout, routing and purchase orders, lifecycle races,
quotes, invoices, payables, payment idempotency, grants, background work, audit, and anonymity
checks on every response and under each tenant's RLS) pass against a real Postgres as the
unprivileged `propanet_app` role, on a copy with 1M offers, 1M orders and 3M order lines.
Databases created before then need `yarn db:migrate:deploy` (the merchant-of-record migration
takes minutes on a large database; read its header).

**RLS is enforced on RETURNING too.** `create()` issues `INSERT … RETURNING`, and Postgres checks
returned rows against the table's SELECT policies. A write the caller may perform but not read
back fails as an RLS violation — use `createMany`/`updateMany` there (see `AccessRequestsService`).
Any new write path must be exercised by the e2e suite: four such failures shipped before one was.

Deferred (architecture supports them; not built): delivery/logistics, attribute-scope-heavy
approval limits and the layer-3 policy engine, `TradingRelationship` (the marketplace is open by
product decision), `ServiceAccount` machine identities, multi-cluster `business_placement`,
per-tenant SSO federation, and MFA on the platform plane. Design new tables and flows to fit these,
but don't build them until needed.

---

## Architecture

NestJS modular architecture.

- **Controllers**: thin. Validate input (DTOs), delegate to services, shape the response. No DB or
  business logic. Tenant controllers are guarded by `TenantAuthGuard` + `PermissionGuard`.
- **Services**: own all business logic and DB access. Business-scoped access via `withTenant()`.
- **Modules**: one per domain. Cross-cutting infra (`prisma`, `tenant`, `authz`, `common/audit`,
  `auth`) is `@Global`.

### Documents belong to one side

Each document is owned by one business plus Propanet (rule 1). The buyer's request is readable
by the suppliers invited to it through `rfq_invitations` (the one two-party table) and never
writable by them; everything else a party reads is its own. `OrderBuyerNote` is buyer-private
beside the buyer's own order; a supplier's working notes live on its own purchase order.

When one step must change both sides — a supplier confirming its purchase order moves the buyer's
order; a buyer cancelling cancels the supplier's purchase order — the caller's own authority is
checked in its own scope, then the other side's change runs **as Propanet inside the same
transaction** with `PlatformDbService.systemStep(tx, fn)`. Never widen a tenant policy to reach
the other side's rows. Lock the order before its purchase order, then products by id.

`WITH CHECK` is deliberately tighter than `USING` where a party may read what it may not
write (a buyer reads Propanet's sent quote and may only move it to accepted/rejected).

### The two DB planes

| Accessor | GUC set | What it grants |
|---|---|---|
| `TenantDbService.withTenant()` | `app.business_id` | the caller's own tenant scope |
| `TenantDbService.runAsUser()` | `app.user_id` | a user's own memberships, pre-tenant |
| `PlatformDbService.withPlatform()` | `app.platform_actor` | cross-tenant SELECT (staff oversight) |
| `PlatformDbService.withSupportGrant()` | both | acting inside ONE tenant, audited as staff |
| `PlatformDbService.withProvisioning()` | both | creating/administering the customer account itself |
| `PlatformDbService.runAsSystem()` | `app.platform_actor='system'` | Propanet's own automated steps (background work: RFQ routing, sweeps) |
| `PlatformDbService.systemStep(tx, fn)` | switches an open tenant transaction to `system` for `fn`, then restores it | the other side's half of a two-sided step (see above) — never a way around the caller's own checks |

`withProvisioning()` sets the same two GUCs as `withSupportGrant()` but needs no grant, because
the account record — which business exists, who may sign in for it, with what role — is Propanet's
own relationship rather than the customer's data (rule 13). It is narrow by convention, not by RLS:
`PlatformProvisioningService` is its only caller and touches identity and membership rows alone.

There is no eighth option. If a feature seems to need one, it belongs on one side of that line and
the decision has not been made yet — ask.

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
- When a client needs structured context to act on an error (which basket lines failed), throw
  `new XException({ message, details: { … } })`. The exception filter forwards `details` and
  nothing else a thrower attaches. See [`../docs/api-guidelines.md`](../docs/api-guidelines.md).
- A cancelled statement (`statement_timeout`), a transaction timeout or an exhausted pool is a
  503 "narrow it", not a 500 — the filter maps them.
- Return identical, generic errors for "user not found" vs "wrong password" (auth already does).
- Business validation failures throw specific exceptions, not generic 500s.

---

## Security

- Assume every endpoint is public unless explicitly guarded. Apply auth guards deliberately. The
  permission guards fail closed: a tenant route needs `@RequirePermission` or `@AnyMember()`, a
  staff route `@RequirePlatformPermission` or `@AnyStaff()`, or it is refused — and
  `route-coverage.spec.ts` fails the build for a route that declares neither.
- Check capability as well as permission: `requireCapability(ctx, 'buy' | 'sell')` in a service
  refuses a business that cannot trade on that side.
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
  (`class-validator`) before business logic.
- Every list uses [`src/common/pagination.ts`](src/common/pagination.ts): `pageWindow()` clamps
  and refuses offsets past `MAX_OFFSET`, `count({ where, take: COUNT_CAP })` bounds the count, and
  `pageResult()` builds the `{ data, meta }` envelope (with `totalIsExact`). Order newest-first
  with an `id` tie-breaker, and back that order with an index on the list's filter columns plus
  `createdAt DESC` — see [`../docs/scalability.md`](../docs/scalability.md).
- List rows are summaries: return counts (`lineCount`), not child collections.
- Lifecycle documents return `availableActions` narrowed by the caller's permissions, not just
  their party. `GET /api/v1/memberships/me` returns a member's own roles and permissions.

---

## Performance

- Avoid N+1; use `include`/`select` deliberately. Select only needed fields. Paginate all list
  endpoints. Don't add caching until a real bottleneck is measured. Two caches exist, both
  measured and both in-process: the authz grant cache (invalidated by `permsVersion`) and the
  60-second platform metrics cache (whole-table aggregates; see `PlatformMetricsService`).
- **Never put a relation `_count` in a list's `select`.** Prisma compiles it to a join against a
  GROUP BY over the whole child table (4.4 s on 3M order lines). Count for the page's ids with
  `groupBy` + `countsByParent` ([src/common/list-helpers.ts](src/common/list-helpers.ts)).
- **Search cannot use an index under RLS.** `ILIKE`/`LIKE`/`@@` are not `LEAKPROOF`, so Postgres
  will not use them as index conditions behind a row-security policy — a trigram index would only
  cost writes. Equality, range comparisons and `starts_with` are leakproof. Read
  [`../docs/scalability.md`](../docs/scalability.md) before changing search.

---

## Logging

- No `console.log` in application code (seed/scripts excepted). Use Nest's `Logger`. Log errors,
  warnings, and significant business events. Never log secrets.
- Every access and error line already names the caller (`business=… user=…` / `staff=…` /
  `anonymous`, from `src/common/http/caller.ts`) and the request id. Log ids, never emails or
  names.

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
- Local Postgres: `docker compose up -d db`
- Dev server: `yarn start:dev`
- Build / typecheck: `yarn build`
- Lint: `yarn lint`
- Test / e2e: `yarn test` / `yarn test:e2e`
- Migrate (dev / deploy): `yarn db:migrate` / `yarn db:migrate:deploy`
- Seed permissions + role templates (tenant AND platform): `yarn db:seed`
- Provision the FIRST staff account: `yarn staff:create --email you@propanet.ae --role "Platform Admin"`
  (later ones are made in the admin console — there is deliberately no bootstrap endpoint)
- Demo data (DEV ONLY): `yarn demo:seed [--reset]` fills the database through the real API and
  writes chosen demo passwords to `../DEMO_CREDENTIALS.md` ([scripts/seed-demo.ts](scripts/seed-demo.ts))
- Check RLS coverage: `yarn check:rls` (fails if any business-scoped table lacks forced RLS, or if
  a declared two-party table lost a party column)

### Before committing

Run `yarn build && yarn lint && yarn test && yarn check:rls`, and `yarn test:e2e` against a
migrated, seeded database reached as `propanet_app` (use a separate database, e.g. `propanet_test`
— the suite writes rows). CI runs all of them plus a schema-drift gate
(`prisma migrate diff --exit-code`) against a real Postgres — RLS cannot be tested any other way.

State transitions are compare-and-set (`updateMany({ where: { id, status: expected } })` and a
count check), and read-modify-write on money is row-locked (`SELECT … FOR UPDATE`). Follow those
patterns for any new transition or balance. A write that replaces a document's children (quote
lines) claims the parent with that compare-and-set *first*, then replaces them — the other order
lets two writers interleave. Lock several rows in a fixed order (by id), never in whatever order a
query happened to return them.

---

## Working Conventions for AI-Assisted Changes

- Think like a senior backend engineer on this codebase, not a code generator.
- Match existing conventions in the file/module you're editing.
- Keep changes scoped to what was asked; don't add abstractions the task doesn't need.
- If requirements are ambiguous — especially anything touching auth, tenant isolation, or schema
  changes — ask before assuming.
