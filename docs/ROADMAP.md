# Roadmap & pending work

What is **not yet done**. Read this (and
[architecture/identity-and-tenancy.md](architecture/identity-and-tenancy.md)) before
starting new work, so a change fits the intended shape instead of cutting across it.
Completed work is in [../CHANGELOG.md](../CHANGELOG.md).

Status legend: ⏳ outstanding now · 🔭 deferred (design supports it; build when needed).

---

## 1. Outstanding now (blocks "production ready")

### 1.1 Apply the 2026-09-26 migration to existing databases

The full migration chain, seed, `check:rls` and a 28-case e2e suite now run green
against a real Postgres as the unprivileged app role (see the CHANGELOG entry for the
production-readiness audit). Any database created before that audit still needs:

- ⏳ `yarn db:migrate:deploy` — applies `20260926120000_integrity_and_access_hardening`
  (the RLS fixes without which customer sign-in, quotation submission and business
  suspension fail, plus CHECK constraints and indexes). The CHECK constraints refuse to
  apply over rows that already violate them — negative stock or prices, an overpaid
  invoice. Fix such rows first; the migration failing is the correct outcome.
- ⏳ `yarn db:seed` — template roles are now synced exactly, so a permission removed
  from a template in code is revoked on re-seed.
- ⏳ `20260926150000_list_ordering_indexes` (newest-first list indexes),
  `20260926180000_one_order_per_quotation` (unique `orders.quotation_id`) and
  `20260926180100_catalogue_sort_indexes` (price and name sorts). Plain
  `CREATE INDEX` blocks writes while it builds; on a large live table build each
  index `CONCURRENTLY` by hand first (each migration header shows how) and the
  migration becomes a no-op. The unique index refuses to build over duplicate
  quotation orders — the header has the query to find them.

### 1.1a Apply the merchant-of-record migrations (2026-09-27)

- ⏳ `20260926200000_merchant_of_record` — builds Propanet's catalogue from listed
  products, repoints baskets, lists, requests and order lines, issues purchase orders
  for routed orders, moves legacy payments into the ledger, then drops the supplier
  columns from buyer documents. One transaction; **319 s** on 1M offers / 1M orders /
  3M lines. Schedule a window; read the header (and `../../docs/commercial-model.md`)
  first.
- ⏳ `20260926210000_audit_resource_index`, `20260926220000_reopen_legacy_quoted_rfqs`,
  `20260926230000_neutral_legacy_order_snapshots` — small; re-runnable.
- ⏳ `yarn db:seed` — adds the new platform permissions and role grants
  (`platform.catalog.manage`, `platform.rfq.read`, `platform.quote.manage`,
  `platform.payable.manage`, `platform.support.approve`, `platform.work.manage`) and
  retires `role.manage`.
- ⏳ After migrating: staff should reprice migrated catalogue products (they start at
  the supplier's price, i.e. zero margin) and decide C5 (legacy payables).

### 1.2 Money is stored as `double precision`

⏳ Amounts use `Float`, inherited from the original `Product.price`. Every
calculation routes through [src/common/money.ts](../src/common/money.ts) and rounds at
each step, so stored lines always sum to their stored totals — but double is still the
wrong type for money, and this is a billing system.

The fix is `@db.Decimal(12, 2)` (or integer minor units) across every amount column.
It is a focused migration that touches the API contract and the client, which is why
it was not bundled into a release this size. `money.ts` is the single place the
arithmetic lives, so the change has exactly one place to land.

### 1.3 Test coverage still missing

106 unit tests cover the pure logic (lifecycles, pricing, list helpers, guards, route
coverage, backoff, the buyer serializer) and the e2e suite (61 cases in `isolation`,
`trade`, `quotes`, `billing`, `staff`) covers sign-in, isolation, RBAC, the catalogue
and sourcing, checkout, routing and purchase orders, every race fixed, quotes,
invoices, payables and payment idempotency, grants with four-eyes approval, staff role
limits, background work and the audit trail — plus anonymity assertions on every
response and under each tenant's RLS. Not yet covered:

- ⏳ Reports and platform metrics numbers against known fixtures.
- ⏳ A frontend component/browser test setup (the SPA has unit tests only; the screens
  were walked through by hand on 2026-09-27).

### 1.4 Staff authentication has no second factor

⏳ Platform accounts can read across every tenant on the platform, and can now create
more of themselves and every customer login — and they are protected by a password
alone. MFA on the platform plane is the single highest-value security item
outstanding. Rate limiting (5 attempts / 5 min) and immediate revocation via the
per-request DB re-check are in place; neither is a substitute.

Ship it with a **platform refresh token**: staff tokens live 15 minutes with no
renewal, so the console signs staff out every 15 minutes, and the pressure that
creates is to lengthen the token — the wrong fix.

### 1.5 From the architecture review (2026-09-26)

Each is argued, with measurements, in `../../docs/architecture-review.md`.

- ✅ Done 2026-09-27 (see CHANGELOG): durable RFQ routing, session purge, idempotent
  payments, staff screens for billing and routing, four-eyes on write grants,
  fail-closed guards, `RESTRICT` on financial records, the tenant grant feed.
- ⏳ **Refresh secrets are bcrypt-hashed**: two ~55 ms bcrypt calls per refresh caps a
  process near 35 refreshes/s and starves logins. Hash the 256-bit secret with
  SHA-256/HMAC; accept `$2…` hashes for one token lifetime.
- ⏳ **`sessions` still grows with every refresh** (now purged after 30 days).
  Rotating the row in place removes the growth.
- ⏳ **Tenant-visible audit feed.** Grants are now shown to the customer; the
  customer's own audit rows are still not exposed.
- ⏳ **pg deprecation: concurrent queries on one client.** Services run `Promise.all`
  of queries inside one interactive transaction; `pg` warns ("Calling
  client.query() when the client is already executing a query") and pg@9 will throw.
  Serialize the queries inside transactions (or split them across transactions)
  before upgrading.
- ⏳ **Commercial decisions C1–C8, D3, D4, D7** — partial fulfilment, tax on purchase
  orders, payment terms, customer pricing, legacy payables, image hosting, supplier
  price changes, refunds. Each has a seam and a safe default; see
  `../../docs/commercial-model.md`.

---

## 2. Known simplifications to revisit

Deliberate shortcuts that are correct but not final.

- ⏳ **Product decision needed: search semantics under RLS.** Substring search
  (`ILIKE`) can never use an index behind a row-security policy (the operator is not
  `LEAKPROOF`), so catalogue search is a scan: ~0.5 s at 800k listed products,
  linear beyond. Options — prefix search (indexable), a `SECURITY DEFINER` search
  function (a new privileged path), or a search engine — are compared in
  `../docs/scalability.md`. Trigger: ~2M listed products or search p95 > 1 s.
- ⏳ **Product decision needed: categories are free text.** Each seller types its own,
  so the storefront facet grows without bound and fragments ("Coffee" / "coffee").
  A Propanet-managed taxonomy fixes both the UX and the ~300 ms facet query.
- ⏳ **Expiry is enforced but never recorded.** Nothing sets `RfqStatus.EXPIRED` or
  `QuotationStatus.EXPIRED`: a lapsed quote cannot be accepted and a closed request
  refuses quotes, but lists still say "Awaiting decision" / "Awaiting quotes". Needs
  a scheduled sweep — the same scheduler `markOverdue()` is waiting for. A scheduler
  (`@nestjs/schedule` or an external cron hitting a staff endpoint), not a job queue.
- ⏳ **Docs conflict: can staff choose a first password?** The root `CLAUDE.md` says
  passwords are "never chosen by staff"; `ProvisionOwnerDto.password` deliberately
  accepts one (min 12 chars, for deployments without mail) and the console offers
  "Set it myself". Decide which is intended, then align the other.

- ⏳ **Product decision needed: SKUs and image URLs reach buyers.** The catalogue,
  basket and order lines show the supplier's own SKU, and `images` are arbitrary URLs
  the supplier supplied. Both can fingerprint a supplier (a branded SKU prefix, an image
  host) — the exact risk rule 11 describes. Removing them changes what buyers see, so it
  was not done unilaterally. Options: a Propanet-issued catalogue code in place of the
  supplier SKU, and images re-hosted on a Propanet domain.
- ⏳ **Product decision needed: suppliers see SUBMITTED orders.** Checkout records the
  catalogue owner as the order's supplier (it must, to split a basket), so that
  supplier can read the order before Propanet routes it; they cannot act on it until
  ASSIGNED. The schema comment originally said an unrouted order is invisible to
  suppliers. If that is the intent, store the proposed supplier in a platform-only
  column and set `supplier_business_id` at ASSIGNED.
- ⏳ **Refresh-token reuse is refused, not treated as theft.** A replayed (already
  rotated) refresh token gets a 401 but does not revoke the user's other sessions.
  Full reuse detection used to be blocked by the SPA: each tab held its own copy of the
  token, so the second tab to refresh presented a revoked one (and was signed out).
  Since 2026-09-26 the SPA refreshes one tab at a time under a Web Lock, from the token
  another tab last stored — reuse detection is now possible (with a short grace window
  for browsers without Web Locks).
- ⏳ **Staff password reset does not end the current staff token.** A reset takes
  effect at the next sign-in; the outstanding platform token lives out its 15 minutes.
  Suspension, by contrast, is immediate.
- ⏳ **Three advisories remain inside the Prisma CLI** (`mysql2`, `deepmerge-ts`), pinned
  by Prisma itself. The MySQL driver is never loaded by this Postgres app and the merge
  helper only reads our static config, so neither is reachable; they clear when Prisma
  bumps its pins (the CLI is a runtime dependency so the image can run migrations).
- ⏳ **TypeScript is not in strict mode** (`noImplicitAny: false`,
  `strictBindCallApply: false`). `strictNullChecks` is on and the code has no explicit
  `any`; turning on full `strict` is a mechanical but repo-wide change.

- ⏳ **A provisioned password is handed over out of band.** Staff create an account and
  read the generated password back to the customer themselves — there is no email
  delivery, and no forced change on first sign-in. Both are worth having:
  `POST /platform/v1/businesses` should be able to send the credentials, and `User`
  should carry a `mustChangePassword` flag that the login flow honours. Until then the
  `MembershipStatus.INVITED` state is unused: every provisioned membership starts
  `ACTIVE`, because the account is handed over already working.
- ⏳ **No self-service password reset.** A customer who forgets their password has to ask
  Propanet to issue a new one (`PATCH /platform/v1/users/:membershipId`,
  `resetPassword`). A `/auth/forgot-password` flow with a single-use emailed token is
  the missing piece, and it is the one place a customer legitimately changes their own
  credential in a closed marketplace.
- ⏳ **Access requests go nowhere but the queue.** A submitted contact form does not
  notify anyone; staff have to open `/admin/requests`. It also has no bot defence beyond
  the 5/hour throttle — being the only unauthenticated write in the system, it is the
  one endpoint that will eventually meet a script.
- ⏳ **Single JWT secret across audiences.** Audiences are verified strictly, but split
  the signing secret per audience (identity / api / platform) as hardening.
- ⏳ **Rate limits are in-process.** With several API instances each counts alone, so
  the effective limit is N× the configured one (the login limit included). Move
  limiting to the load balancer/WAF or a shared store before scaling out. The grant
  cache does **not** need one: its key includes `permsVersion`, which the tenant
  middleware re-reads from the database on every request, so no node can use a stale
  grant with a current token. The platform permission set is re-read per request.
- ⏳ **RFQ auto-routing is a category match.** `RfqsService.autoInvite` invites up to 12
  sellers who list in the requested categories, newest first. It is a starting point
  with no supplier scoring, no capacity check and no rotation — replaceable without
  touching anything around it.
- ⏳ **Invoicing is manual.** Staff raise each invoice against a delivered order. The
  obvious next step is to raise one automatically on DELIVERED, and to run
  `markOverdue()` from a scheduler rather than an endpoint. (Nothing calls the sweep
  today, so ISSUED invoices only become OVERDUE when staff press the button.) Issuing
  and payments are row-locked, so concurrent staff actions are safe.
- ⏳ **Row-level policies doing column-level jobs.** `products.platform_listing` and
  `businesses.platform_standing` let staff UPDATE whole rows so the service can
  maintain `listed` and a business's standing; `quotations` admits a buyer UPDATE so it
  can accept/reject. RLS cannot restrict a write to certain columns, so the narrowing
  lives in the services. Column-scoped `SECURITY DEFINER` functions or guard triggers
  would move those guarantees back into the database.
- ⏳ **A buyer learns how many suppliers filled their basket** — a basket spanning three
  sellers becomes three order references. Identity is never revealed, but the count is
  a weak signal. Grouping them behind one buyer-facing reference would close it.

---

## 3. Deferred architecture (build when the feature needs it)

Everything below is anticipated by the current schema/seams — do not retrofit the core
to add it; slot it into the existing shape.

- 🔭 **Delivery / logistics.** Parked by product decision. The order lifecycle already
  has OUT_FOR_DELIVERY and `OrderFulfillment` carries carrier and tracking, so a
  delivery agent model slots in against those rather than needing new order states.
- 🔭 **Attribute scope (layer 2) in anger** — the `scope` column and `can()` predicates
  exist; wire real `approvalLimit` / `warehouses` / `costCenters` into procurement.
  `order.approve` is seeded but nothing enforces an approval threshold yet.
- 🔭 **Policy engine (layer 3)** — separation of duties (raiser ≠ approver), approval
  chains, delegation. Compose with `can()`, evaluated in-process.
- 🔭 **`TradingRelationship`** — the marketplace is open by product decision (any buyer
  sees every listed product). If negotiated per-buyer pricing or gated access is ever
  wanted, it belongs here rather than as a special case in the catalogue query.
- 🔭 **Service accounts** — machine identities (ERP / marketplace) as OAuth
  client-credentials principals with their own grants; audited as
  `actor_type = service_account`.
- 🔭 **Business hierarchy** — `Business.parentId` exists but is unused; wire subsidiary
  roll-ups when enterprises with subsidiaries arrive.
- 🔭 **Multi-cluster placement** — a `business_placement(business_id, cluster)` map so a
  large/region-restricted tenant can move to a dedicated database without app changes.
- 🔭 **Per-tenant SSO federation** — OIDC/PKCE against a customer realm, SAML/OIDC by
  verified email domain; RS256 + key rotation.
- 🔭 **Observability beyond logs** — structured access logs and request ids are in
  place. Metrics, tracing and error aggregation (OpenTelemetry, Sentry) are not.

---

When you finish an item, move it into [../CHANGELOG.md](../CHANGELOG.md) and delete it
here.
