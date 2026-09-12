# Identity, tenancy and authorization

Reference for Propanet's identity model. Read this before touching auth, permissions,
or any table with a `business_id`. It describes what is **implemented today** and, where
noted, what is deliberately **deferred**.

## The two planes

There are two kinds of principal, and they share nothing — no table, no login, no
token audience.

**Tenant plane** — customer business users. Permissions scoped to a single business
(`order.approve`). They live in `users` / `memberships` / `roles` / `permissions`.

**Platform plane** — Propanet's own staff (support, finance, ops, engineering).
Permissions are global and module-scoped (`platform.billing.read`). They live in
`employees` / `platform_roles` / `platform_permissions`. *(Tables exist; the full
staff runtime — login app, MFA, support grants — is deferred.)*

A staff member never receives a `Membership`. To view tenant data they will open a
`SupportAccessGrant`: time-boxed, tied to a ticket reference, read-only by default,
visible in the tenant's own audit feed. The `support_access_grants` table exists; the
enforced grant/impersonation flow is deferred.

Rationale: a single `isStaff` boolean means one bad line of code turns a customer into
a global reader. Two disjoint models make that failure structurally impossible rather
than merely unlikely.

## Tenancy model

Pooled shared-schema. One `users` table, one `products` table, one of everything —
each business-scoped row carrying `business_id`. NOT schema-per-tenant and NOT
database-per-tenant: at thousands of businesses those require thousands of migrations
and collapse under catalog bloat.

Isolation is enforced by two independent locks:

1. **Application layer** — `TenantDbService.withTenant()`
   ([src/tenant/tenant-db.service.ts](../../src/tenant/tenant-db.service.ts)) resolves
   the business from `AsyncLocalStorage` and opens a transaction that calls
   `set_config('app.business_id', <id>, true)`.
2. **Database layer** — Postgres row-level security
   ([prisma/security/rls.sql](../../prisma/security/rls.sql)). Every business-scoped
   table has a forced policy comparing `business_id` to that setting. A query that
   forgets to filter returns zero rows instead of another tenant's data.

Lock 2 exists because lock 1 depends on humans not forgetting. Humans forget.

`current_setting('app.business_id', true)` returns NULL when unset, so an unscoped
connection sees nothing. It fails closed.

The app connects as a **non-superuser role without BYPASSRLS** (`propanet_app`,
[prisma/security/roles.sql](../../prisma/security/roles.sql)). Migrations and the seed
run as the owner. `check:rls` fails the build if any business-scoped table lacks a
forced, policied RLS setup.

### A second GUC: `app.user_id`

The membership-listing and token-exchange flows must read a user's memberships across
*all* their businesses, before any one business is chosen. `TenantDbService.runAsUser()`
sets `app.user_id`, and the `memberships` policy admits `user_id = app.user_id` for
reads (writes still require a business context). This is the only cross-business read
path, and it only ever exposes the caller's own memberships.

### Placement (deferred)

A `business_placement(business_id, cluster)` mapping — so a large or region-restricted
tenant can be moved to a dedicated database without touching app code — is planned but
not yet built.

## Entity shape

```
User                id, email, status                         — NO businessId
Business            id, slug, parentId?, canBuy, canSell, status  — the tenant root
Membership          id, userId, businessId, status, permsVersion  — unique(userId, businessId)
Session             id, userId, tokenHash, expiresAt, revokedAt   — hashed refresh tokens

Permission          code ("order.approve"), module
Role                id, businessId?, name, isTemplate         — null businessId = system template
RolePermission      roleId, permissionCode, businessId?
MembershipRole      id, membershipId, roleId, businessId, scope    — scope carries the limits

Employee            id, email, status                         — platform plane
PlatformRole / PlatformPermission / PlatformRolePermission / EmployeeRole
SupportAccessGrant  employeeId, businessId, reason, ticketRef, expiresAt   — schema only

AuditLog            actorType, actorId, onBehalfOf?, businessId?, action, resource, before, after
Product             id, businessId, name, price, stock        — the vertical-slice domain table
```

`parentId` on `Business` is unused today. It exists because enterprises with
subsidiaries will arrive, and adding a hierarchy to a live tenant model later is
extremely expensive.

`Business.status` includes `UNCLAIMED` — a buyer can invite a supplier who has no
account yet, creating a business record with no users, claimed later via domain
verification. Do not assume a business has users.

## Authorization

Three layers, in order. The single call site is `can(grant, code, resource?)`
([src/authz/can.ts](../../src/authz/can.ts)); services use
`AuthzService.assert(code, resource?)` and routes declare `@RequirePermission(code)`.

1. **RBAC** (implemented) — `membership → roles → permissions`. Roles are rows, not
   code. System templates (Owner, Admin, Procurement Manager, Finance, Warehouse,
   Staff) have `businessId = null`; tenants may author their own.
2. **Attribute scope** (seam implemented) — the `scope` JSON on `MembershipRole`:
   `{ approvalLimit, warehouses, costCenters }`. Pure RBAC cannot express "may approve
   orders under ₹5,00,000 for the Kochi warehouse" without producing role names like
   `Finance_Manager_Kochi_Under_5L`. `can()` evaluates these predicates when a resource
   is supplied; procurement features will exercise them.
3. **Policy** (deferred) — separation of duties (the raiser of a purchase request may
   not approve it), approval chains, delegation. Evaluated in-process. `can()` is the
   composition seam.

Grants are cached per membership and invalidated by a `permsVersion` counter bumped on
any role or scope change. **The permission list is never put in the token** — revoking a
permission takes effect on the next request, not after the token expires.

## Auth flow

1. `POST /auth/register` / `POST /auth/login` — email + password (bcrypt). Login returns
   a short-lived **identity token** and a rotating **refresh token** (`<sessionId>.<secret>`,
   only the secret's bcrypt hash stored in `sessions`).
2. The identity token proves the human. It grants access to nothing.
3. `GET /auth/memberships` returns the businesses this user belongs to.
4. `POST /auth/token { businessId }` — requires an ACTIVE membership; mints a short-lived
   **tenant-scoped access token** (`aud: propanet-api`, `bid`, `mid`, `pv = permsVersion`).
5. Every `/api/v1` call carries that token. `TenantContextMiddleware`
   ([src/auth/middleware](../../src/auth/middleware/tenant-context.middleware.ts))
   verifies it, re-checks the membership is still ACTIVE and its `permsVersion` matches,
   then opens the request context.

The IdP answers "who is this person". It never answers "what may they do".

*(Deferred: OIDC/PKCE against a customer realm, per-tenant SAML/OIDC by verified email
domain, RS256 + key rotation. The token-exchange shape above is what enables
multi-business users and instant revocation; the federation is an integration layer on
top.)*

## API surface

```
/api/v1/*        tenant API   — business derived from JWT, RLS enforced
/platform/v1/*   staff API    — separate token audience, network-restricted (deferred)
/auth/*          register, login, membership listing, token exchange, refresh, logout
```

Tenant ids never appear in URLs. `/api/v1/products/:id` — not
`/api/v1/businesses/:businessId/products/:id`. A business id in the path is
user-controlled input and therefore an IDOR waiting to happen. Onboarding
(`POST /api/v1/businesses`) is the one tenant-path route guarded by the *identity*
token and excluded from the tenant middleware, because the business does not exist yet.

## Cross-tenant documents (deferred)

RFQs, quotations and purchase orders will belong to TWO businesses (`buyerBusinessId` +
`supplierBusinessId`) with an RLS policy allowing either side; anything private to one
side lives in a separate side table owned by exactly one business. Not built yet — when
it is, never add a private field directly to a shared trade document.

## Machine identities (deferred)

ERP and marketplace integrations will be `ServiceAccount` rows with OAuth client
credentials and their own permission grants — not "a user with an API key" — appearing
in the audit log as `actor_type = service_account`.
