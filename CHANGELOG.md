# Changelog

All notable changes to the Propanet backend are recorded here. Format follows
[Keep a Changelog](https://keepachangelog.com/); dates are ISO-8601.

For work **not yet done** — outstanding verification and deferred architecture —
see [docs/ROADMAP.md](docs/ROADMAP.md).

---

## [Unreleased]

### Business activity for staff, and buyers' order reviews — 2026-11-14

The product owner's request: a business page that shows what the business is doing, as a
buyer and as a seller, and buyer reviews that count against the supplier that delivered.
Migration `20261114170000_order_reviews_and_staff_basket_read`.

#### Added

- **Order reviews.** `order_reviews` (buyer-owned, one per order): rating 1–5 (CHECK),
  issues from a fixed list (`ORDER_REVIEW_ISSUES`: late, damaged, wrong items, missing items,
  quality, packaging) and a comment. `GET/PUT /api/v1/orders/:id/review` — reading needs
  `order.read`, writing `order.create`, and only a DELIVERED order can be reviewed (409
  before). The buyer may revise it. Audited (`order.review` / `order.review_update`).
  RLS: the buyer, and staff read; **no supplier policy** — a supplier never reads a review.
  The staff order detail carries `review`.
- **Buying activity** — `GET /platform/v1/businesses/:id/buying` (`platform.business.read`):
  orders and spend today / 30 days (with the 30 before) / all time, a 30-day daily series
  (UAE days), open orders by status, recent orders with their rating, top products (90
  days), invoices (outstanding, overdue, paid; unpaid listed first), the basket at list
  price, the saved list (with what was bought in 90 days), and the reviews it wrote.
- **Selling activity** — `GET /platform/v1/businesses/:id/selling`: purchase orders and
  sales by the same windows and daily series, open purchase orders, offers by status, top
  products, payables (owed, overdue, paid), reliability over 90 days (fulfilment rate,
  on-time rate, average hours to confirm), issues (declined, unconfirmed after 24 h, late —
  past the order's requested date, or issue date + the longest lead time), and buyers'
  reviews of orders it delivered (worst first, issue counts, other suppliers on the order).
  `BusinessActivityService`; staff-only by construction.
- **Staff read baskets and saved lists.** `platform_read` (SELECT only) on `cart_items` and
  `procurement_list_items`. Buyer notes stay buyer-private.
- e2e: `test/business-activity.e2e-spec.ts`.

### Product templates, a seller's products, and blocking — 2026-11-14

The product owner's request: a seller's products are managed from its business page, staff
can block or remove one and edit the product, and every catalogue product is a template the
staff match supplier requests against. Migration
`20261114160000_product_templates_and_offer_blocks`.

#### Added

- **Product template.** `catalog_products` gains `brand`, `pack_size`, `gtin` (indexed) and
  `specifications` (label/value pairs, max 20; `ProductTemplateDto` in
  `common/product-template.dto.ts`). A barcode is digits only, 8/12/13/14 long; spaces and
  dashes are stripped. Buyers get brand, pack size and specification (`CATALOG_FIELDS`), never
  the barcode. Staff catalogue search treats an 8–14 digit term as an exact barcode and also
  matches brand.
- **Product requests carry brand, pack size and barcode**, and the staff match list ranks a
  barcode match first, then brand + name, name, category (with a pack-size bonus), returning
  `matchedBy` per candidate.
- **Assigning a product to a seller** — `POST /platform/v1/offers` (`platform.catalog.manage`):
  creates the seller's offer on agreed terms (code, cost, stock, minimum, lead time), offered
  and mapped to the catalogue product, priced by its method. 409 if the seller already
  supplies it, or (`details.field = 'sku'`) if the code is taken.
- **Blocking a seller's product** — `POST /platform/v1/offers/:id/block` (reason required) and
  `/unblock`. `products.blocked_at` / `blocked_reason` / `blocked_by`. A blocked offer is not
  listed (`isListed` takes `blocked`), is skipped by sourcing and the listing sweep, and the
  seller cannot re-offer its way past it; the seller sees `blocked` and the reason. Audited.
- **Staff product list filters.** `GET /platform/v1/products` takes `category` and `state`
  (`selling | paused | blocked | unassigned | archived`), searches the PN code too, and
  returns each row's `state`, `sellPrice` and a catalogue summary (category, unit, images,
  brand, pack size).
- e2e: `test/seller-products.e2e-spec.ts` (template and buyer view, assign, block/unblock,
  barcode match).

### One blended price, and tied suppliers racing — 2026-11-14

The product owner's decisions. Design: `../docs/multi-supplier-sourcing.md`. Migration
`20261114150000_tied_supplier_race`.

#### Changed

- **Buyers see one price per unit.** A quantity that runs past the cheapest stock is priced
  at one blended price — the parts' total over the quantity, rounded to the fils — and the
  line total is that × the quantity (`blendedLine` replaces `tieredLine`). Buyer quantity
  prices carry `blended` and `startingUnitPrice`; `tiers` are no longer sent to the buyer,
  and buyer order lines carry `blended` instead of `priceBreakdown` (kept on the row for
  staff).

#### Added

- **Tied suppliers race.** `purchase_orders.competition_id`: a share that another supplier
  can supply whole at the same cost is sent to every such supplier; the first to confirm
  keeps it, the rest are cancelled in the same transaction
  (`FulfilmentService.tiedRivals`, `awardCompetition`, `promoteRival`). A late confirmation
  gets 409 "Another supplier confirmed this order first". Re-planning withdraws the whole
  race; staff "Mark confirmed" confirms one per race. Supplier POs carry `competing`.
- e2e: four race cases in `test/sourcing.e2e-spec.ts`.

### Quote requests retired — 2026-11-14

The product owner's decision: with fixed-price ordering, buyers buy from the catalogue and the
request → supplier quotation → Propanet quote chain is no longer needed.

#### Removed

- Modules `rfqs`, `quotations`, `quotes` (tenant `/api/v1/rfqs`, `/api/v1/quotations`,
  `/api/v1/quotes`; staff `/platform/v1/rfqs`, quotes), the `rfq.route` background job and
  the quotation/quote/request expiry sweeps. Staff metrics lose `rfqs.awaitingQuote`.
- Permissions `rfq.create`, `rfq.read`, `quotation.create`, `quotation.read`,
  `quotation.decide`, `platform.rfq.read`, `platform.quote.manage` (retired by the seed).
- `test/quotes.e2e-spec.ts`; the demo seed's request scenarios.

#### Changed

- Migration `20261114140000_retire_quote_requests` (data only) closes what was in flight:
  open requests → `CANCELLED`, quotations and quotes → `WITHDRAWN`, queued `rfq.route` jobs →
  `FAILED`. The tables and their RLS stay for history; orders keep `rfq_id`/`buyer_quote_id`.
- `WorkKind` is open (`string`): no job kind is registered today.

#### Fixed

- The product-request controllers (added the same day) were not behind the tenant and staff
  context middleware, so every product-request call would have failed with no context.
  Added to both middleware lists and to `route-coverage.spec.ts`.

### Fixed-price orders, and suppliers selling only assigned products — 2026-11-14

The product owner's decisions: a shop order is placed at the price shown and goes straight
to its suppliers; a supplier sells only products Propanet assigns it, and asks for new ones.
Migration `20261114130000_fixed_price_orders_and_product_requests`. Design:
`../docs/procurement-flow.md`, `../docs/multi-supplier-sourcing.md`.

#### Changed

- **Checkout routes the order.** In the same transaction as the order, each supplier gets
  one purchase order for its shares at the offer's cost (`FulfilmentService.routeOpenShares`);
  the order is `ASSIGNED` when placed. The buyer's price is fixed.
- **A supplier's decline is re-sourced automatically** from the next cheapest offers,
  excluding that supplier (`FulfilmentService.sourceOpenUnits`, allocation origin `SYSTEM`).
  Units no offer covers put the order back in routing.
- **Staff re-planning sends at once** (plan, choose suppliers). `POST /platform/v1/orders/:id/route`
  now sources uncovered units and sends anything unsent; 409 when nothing could be sent.
- `sourcing.state` is `NEEDS_PLAN` | `READY_TO_ROUTE` | `ROUTED` | `CLOSED`; `unverifiedShares`
  became `unroutedShares`, `priceChangePending` is gone.
- **Supplier products** (`/api/v1/products`): no create, no delete; PATCH accepts only the
  supplier's code and terms (price, stock, minimum, lead time, validity, status).
  `product.delete` is retired. Support act-as is update-only (price, stock).
- Staff metrics carry `productRequests.pending`.

#### Added

- **Product requests**: `product_requests` (supplier-owned, RLS `owner_all` + `platform_manage`).
  Supplier: `GET/POST /api/v1/product-requests`, `GET /:id`, `POST /:id/withdraw`. Staff:
  `GET /platform/v1/product-requests` (with `pendingCount`), `GET /:id` (with catalogue
  matches), `POST /:id/approve` (`catalogProductId` or a new `product`), `POST /:id/reject`.
  Approval creates the supplier's offer (RLS `platform_assign` on products) and maps or creates
  the catalogue product in one transaction (`CatalogAdminService.createIn` / `mapOfferIn`).
  The supplier's view never includes the catalogue product.
- Migration converts every unmapped, unarchived offer into a pending request linked to it;
  mapping such an offer from the offers screen closes its request.
- e2e: `test/product-requests.e2e-spec.ts`; trade, sourcing, staff, isolation and quotes
  specs rewritten for the new flows (the harness assigns offers as Propanet does).

#### Removed

- Order verification (`POST /platform/v1/orders/:id/sourcing/verify`) and buyer price
  revisions (propose, withdraw, accept, reject). Open revisions are withdrawn by the
  migration; decided ones stay readable as history.

### Buyer catalogue categories — 2026-11-14

Propanet can limit a buying business to some of the catalogue's categories. Migration
`20261114120000_buyer_catalogue_categories` (one metadata-only column; every existing
business keeps the whole catalogue).

#### Added

- `businesses.catalog_categories` (`text[]`, default empty = whole catalogue), set
  only by staff.
- `src/catalog/buyer-scope.ts`: `buyerCatalogScope(tx, businessId)` — `listed` plus
  `category IN (…)` when categories are set. Used by every buyer read of
  `catalog_products`: browse (a chosen category narrows the scope, never replaces it),
  the category facet, a product page and its quantity price (404 outside the scope),
  saved list and basket (out-of-scope rows reported unavailable; adding one is a 404),
  checkout (409 with `details.productIds`) and request lines (400). Staff paths and
  Propanet's quotes are not scoped.
- `PUT /platform/v1/businesses/:id/catalog-categories` (`platform.business.manage`):
  trims, de-duplicates and sorts; audited as `business.catalog_categories_update` in
  the customer's feed. `catalogCategories` is returned on staff business reads.
- `GET /platform/v1/catalog/categories` (`platform.product.read`): every category with
  product and listed counts, for staff pickers.
- Catalogue product `category` is trimmed on create and edit (still required).
- e2e: `test/catalog-categories.e2e-spec.ts`.

### Multi-supplier sourcing — 2026-10-06

One catalogue product, many supplier offers: a quantity is split across the cheapest
offers first and priced share by share; staff verify each supplier's price before any
purchase order is sent; one order can have several purchase orders. Design and
decisions: `../docs/multi-supplier-sourcing.md`. Migration
`20261005120000_multi_supplier_sourcing`.

#### Added

- **Quantity allocation** (`src/sourcing/allocation.ts`): `allocateCheapest` — cost
  first, preferred offer on a tie, then offer id; reports the uncovered quantity;
  `priceTiers` groups units by Propanet's price for the buyer.
- **Per-offer prices** (`catalog_offer_prices`, platform-only): repricing applies the
  method to every offer from its own cost; mapping an offer prices it; the listed price
  follows the offer sourced first (`refreshAvailability`).
- **Buyer quantity pricing** (`catalog/buyer-pricing.ts`, `sourcing/quantity-pricing.ts`):
  basket lines carry `pricing` (tiers, average, available, remaining);
  `GET /api/v1/catalog/:id/price?quantity=`; order lines carry `priceBreakdown`.
- **Order sourcing plan** (`order_line_allocations`, platform-only): checkout snapshots
  the allocation; staff re-plan (`POST /platform/v1/orders/:id/sourcing/plan`), set a
  line by hand (`PUT …/lines/:lineId/sourcing`), verify supplier-confirmed costs
  (`POST …/sourcing/verify`) and route (`POST …/route`, one purchase order per supplier,
  refused while anything is unverified). The staff order view returns each line's shares,
  offers in sourcing order, supplier contacts (`platform.business.read`) and
  `sourcing.state`.
- **Order price revisions** (`order_price_revisions` + `_lines`, buyer-owned): staff
  propose (`POST /platform/v1/orders/:id/price-revisions`) and withdraw; the buyer
  accepts or rejects (`POST /api/v1/orders/:id/price-revisions/:revisionId/accept|reject`,
  `quotation.decide`). Accepting re-prices the order only if it is unchanged; the old
  prices and breakdown stay on the revision.
- `GET /platform/v1/catalog/:id/allocation?quantity=`: staff preview of a quantity's split,
  cost, price and margin.
- Checkout `expectedTotal` guard (409 when the basket total moved).
- Audit: `order.sourcing.plan`, `order.sourcing.verify`, `order.route` (platform),
  `order.price_revision.propose|withdraw|accept|reject`.

#### Changed

- **Checkout places one order** per basket (was one per source), priced per quantity,
  and refuses a line larger than the offers can cover.
- **Several purchase orders per order.** The one-active-purchase-order index is dropped;
  the order follows the slowest of its purchase orders (`FulfilmentService.syncOrderStatus`);
  a decline supersedes only that supplier's share; cancel cancels every undelivered one;
  return to routing withdraws only unconfirmed ones; re-planning an order already with its
  suppliers stays off the buyer's timeline.
- **Preferred offer** only breaks a tie on cost (it used to override price), and is no
  longer set automatically when a product is created or an offer mapped.
- Accepting a Propanet quote records the order's plan from the quotation (verified, routed).
- Staff order list returns `purchaseOrders`, `suppliers`, `cost`, `unverifiedShares`,
  `priceChangePending`; the buyer order list returns `priceChangePending`.

#### Removed

- `GET /platform/v1/orders/:id/sourcing` and `POST /platform/v1/orders/:id/assign`
  (replaced by plan / verify / route), and `chooseSources`.

### Merchant of record — 2026-09-27

Propanet now sells to buyers at its own prices and buys from suppliers at theirs, with
separate documents for each side. The model as built, and the business decisions it
leaves open: `../docs/commercial-model.md`. The pass report, with every command run:
`../docs/commercial-pass-report.md`.

#### Added

- **Propanet's catalogue** (`catalog_products`, `PN-` codes) with stored prices, and
  **sourcing** (`catalog_product_sourcing`): many supplier offers per product, one
  preferred, eligibility (offered, current, business may sell), aggregated stock.
  Staff catalogue desk at `/platform/v1/catalog` (create from an offer, edit, list,
  reprice with `expectedPrice` compare-and-set, map/unmap/prefer offers).
- **Pricing** (`src/common/pricing.ts`): markup on cost, margin on price, fixed amount,
  manual; `marginFigures` for staff. `buyerUnitPrices` is the single seam for
  customer-specific pricing.
- **Supplier offers**: `products` carry the price to Propanet, minimum order, lead time
  and validity; the supplier sees `sourced`, never the catalogue product.
- **Propanet quotes** (`buyer_quotes`, `QT-`) built by staff from one supplier quotation
  (revisions supersede; one draft and one sent at a time), accepted by the buyer at
  `/api/v1/quotes/:id/accept`, which places the order and issues the purchase order in
  one transaction.
- **Purchase orders** (`purchase_orders`, `PO-`) — the supplier's document: confirm
  (commits stock), decline with a reason (back to routing), pack, dispatch, deliver,
  fulfilment notes. Staff routing with sourcing options, agreed line costs and
  re-routing until confirmed.
- **Payables** (`supplier_payables`, `PAY-`) raised on delivery; supplier view and
  staff desk with the supplier's invoice number, due date, payments and void.
- **Payment ledgers** for invoices and payables, idempotent on the payment reference.
- **Durable background work** (`pending_work` outbox, leases, backoff, dead letter)
  with an in-process scheduler; RFQ routing runs on it. **Sweeps**: quotation and quote
  expiry, request expiry, lapsed offers, overdue invoices, session and job purges.
  Staff desk at `/platform/v1/work`.
- **Four-eyes support grants**: write access needs a second staff member's approval
  (`platform.support.approve`; database `CHECK` against self-approval). Tenant feed
  `GET /api/v1/support-grants`.
- **Staff audit trail** `GET /platform/v1/audit` (index `audit_log(resource_id,
  createdAt)`), request desk `/platform/v1/rfqs`, invoice desk, metrics for margin,
  payables, requests awaiting a quote and failed work.
- **503** for an unreachable database, dropped connection or exhausted pool.
- Platform permissions `platform.catalog.manage`, `platform.rfq.read`,
  `platform.quote.manage`, `platform.payable.manage`, `platform.support.approve`,
  `platform.work.manage`.

#### Changed

- **Every document belongs to one side.** Orders, order lines, events and invoices lost
  their supplier columns; quotations are supplier-owned; the only two-party table is
  `rfq_invitations`. `check:rls` classifies tables and enforces it.
- The order lifecycle is buyer ↔ Propanet only; fulfilment arrives from the purchase
  order (`systemStep` inside the same transaction). `ASSIGNED → SUBMITTED` returns an
  order to routing.
- Suppliers see a request as `OPEN` while Propanet has quoted it (`QUOTED` is not
  theirs to know), and their `OPEN` filter matches both.
- Buyer order and invoice lines return only Propanet-format codes (`buyerLineCode`).
- Permission guards fail closed; `@AnyMember()` / `@AnyStaff()` mark the intentional
  open routes, and `route-coverage.spec.ts` checks every controller.
- Financial foreign keys are `RESTRICT`.
- Lists count children for the page's ids only (`countsByParent`); exact reference
  searches use the unique index (`referenceSearch`).
- The staff metrics run in three concurrent transactions.

#### Fixed

- Relation `_count` in list selects scanned whole child tables (4.4 s on 3M order
  lines, statement timeouts under load).
- Staff metrics exceeded the 5 s transaction timeout once extended.
- Migration references (`PO-`, `PN-`) could collide past the pad width
  (`lpad` truncates); fixed with `greatest(width, length)`.
- Legacy `QUOTED` requests with no Propanet quote were stranded; reopened.
- Legacy order snapshots exposed supplier product codes and quotation references to
  buyers; replaced with Propanet codes and neutral notes.

#### Removed

- `OrderFulfillment` (supplier notes moved onto the purchase order), the buyer's
  quotation accept/reject routes (buyers act on Propanet's quotes), the supplier view
  of orders, and `role.manage`.

#### Migrations

`20260926200000_merchant_of_record` (319 s on 1M/1M/3M rows, one transaction),
`20260926210000_audit_resource_index`, `20260926220000_reopen_legacy_quoted_rfqs`,
`20260926230000_neutral_legacy_order_snapshots`.

#### Verified

Unit 106/106; e2e 61/61 on repeated runs against a migrated 1M-row copy as
`propanet_app`; `check:rls` (33 tables); drift gate clean; `nest build`; lint.
Browser walkthrough of every persona against a migrated database.

### Architecture review — 2026-09-26

A pass that challenged the architecture rather than cleaning it up. Each fix below was
reproduced (a failing e2e test, an EXPLAIN against 1M products / 3M order lines as
`propanet_app`, or a browser walkthrough) before it was made. Full write-up, including
what was deliberately left alone: `../docs/architecture-review.md`.

#### Fixed

- **Racing quotation revisions corrupted the quote.** `revise()` deleted the lines and
  then updated the header by id alone, so concurrent revisions left several revisions'
  lines beside one set of totals (reproduced 3/3: 2, 3 and 5 lines), and a stale
  revision could pull a quote accepted meanwhile back to DRAFT. The header is now
  claimed with a compare-and-set on the status that was read, before the lines are
  replaced.
- **Tenant reports scanned every order line on the platform.** "Top products" filtered
  `order_lines` by its own (unindexed) party column. It now filters through the order:
  at 3M lines, 110–170 ms → 10–16 ms for typical tenants.
- **A buyer's "quotes received" counted suppliers' unsent drafts** — a number above a
  list that could not show them.

#### Added

- Migration `20260926180000_one_order_per_quotation` — `orders.quotation_id` is unique.
  One quotation raising one order was guaranteed only by the RFQ award's
  compare-and-set; it is now the database's invariant. (Prisma relation
  `Quotation.order` is 1:1.)
- Migration `20260926180100_catalogue_sort_indexes` — the storefront's price and name
  sorts, with and without a category: 235–527 ms → under 1 ms at 800k listed products.
- Access and error log lines name the caller — `business=<id> user=<id>`,
  `staff=<id>` or `anonymous` (`src/common/http/caller.ts`). Reads were previously
  unattributable.

#### Changed

- `adjustStock` locks product rows in id order, so confirmations of orders that share
  products cannot deadlock (precondition verified in the database; not reproduced
  in-process).
- Tests: 66 unit (was 63), 35 e2e (was 33) — revision race, overlapping confirmations,
  and the draft count.

### Production improvement pass — 2026-09-26

Second pass, measured against 1M products / 1M orders and walked in a browser as buyer,
supplier and staff. Full write-up: `../docs/production-improvement-report.md`.

#### Fixed

- **Buyers could read suppliers' draft quotations** by listing with `?status=DRAFT` —
  the requested status replaced the draft exclusion instead of narrowing it. The same
  pattern on invoices is fixed too (latent: invoices are issued straight to ISSUED).
- **Orders raised from a quote committed no stock** and lost the requested unit: quote
  lines never linked the supplier's own product. A line pricing a request line now
  inherits that product when it is the supplier's own; the order line carries the
  request's unit and the product's SKU.
- **Staff order list showed 0 lines on every order** — the select had no lines at all.
- **Checkout's 409 dropped which products failed** — the exception filter kept only
  `message`. Structured `details` now reach the client (and nothing else a thrower
  attaches does).

#### Added

- `GET /api/v1/memberships/me` — the caller's own roles and permissions.
- Order `availableActions` narrowed by the caller's permissions, not only their party.
- `src/common/pagination.ts` — one implementation for all eight lists (they had begun to
  disagree), refusing offsets past 10,000 rows and capping counts (`meta.totalIsExact`).
- Migration `20260926150000_list_ordering_indexes` — newest-first indexes for the
  storefront, category, staff and per-party order lists (667 ms → 3 ms storefront,
  767 ms → <1 ms for a 100k-order buyer). No trigram indexes: under RLS they are never
  used. See `../docs/scalability.md`.
- `DB_STATEMENT_TIMEOUT_MS` (default 5000) and `DB_POOL_MAX` (default 10). A cancelled
  statement, transaction timeout or exhausted pool is a 503, not a 500.
- 60-second in-process cache (single-flight) for `GET /platform/v1/metrics`, whose
  whole-table aggregates took 1.5–2.3 s at 1M orders. Response gains `asOf`.

#### Changed

- Order lists return `lineCount` instead of every line of every order on the page.
- Readiness 503 body is the standard error shape with `details.database`.
- Tests: 63 unit (was 48), 33 e2e (was 28).

### Production-readiness audit — 2026-09-26

The first run of the whole system against a real, RLS-enforcing Postgres with tenants
in it. Migrations, seed, `check:rls` and a new 28-case e2e suite now pass as the
unprivileged app role; every race below is exercised for real. Full write-up:
`../docs/production-readiness-report.md`.

#### Fixed — flows that could not work

- **Customer sign-in** — `GET /auth/memberships` runs under `app.user_id` only, and no
  policy admitted the user's `businesses` rows, so the workspace picker failed. New
  `businesses.member_read` policy.
- **The public contact form** — `INSERT … RETURNING` needs a SELECT policy the anonymous
  caller does not have → 500. Inserts without RETURNING now.
- **Submitting a quotation** — it wrote the buyer's RFQ from the supplier's scope, which
  RLS forbids → 500. The OPEN → QUOTED flip now runs as `system` under a policy that
  admits exactly that transition.
- **Suspending/reinstating a business** — staff had SELECT only on `businesses` → 404.
  New `businesses.platform_standing` policy.
- **Basket quantities and fulfilment in the browser** — CORS did not allow `PUT`.
- **Buyers could not cancel** — the transition route required `order.fulfil`. The
  permission is now chosen per move (`permissionForTransition`).
- **Quotation-accepted orders had no delivery address**; the staff routing queue and
  "awaiting routing" count were always empty; a withdrawn quotation could never be
  re-quoted; a re-routed order's new supplier could not record fulfilment.

#### Fixed — security and integrity

- Suspended businesses and users are cut off on their next request (middleware, token
  exchange, login, refresh), not just delisted.
- Password reset revokes every refresh session. Refresh rotation is compare-and-set, so
  one token cannot mint two sessions. Logout requires the token's secret.
- Login (customer and staff) spends a bcrypt round for unknown emails — no timing oracle.
- `product.update` could publish a listing by editing `status`; now requires
  `product.publish`, as does creating straight into PUBLISHED.
- Staff order transitions obey the lifecycle table; routing only from
  SUBMITTED/ASSIGNED; a supplier can no longer be sent its own purchase.
- Quotations: must be invited, line `rfqLineId` must belong to the RFQ, `productId` must
  be the supplier's own; buyers cannot open drafts by id; the buyer's id no longer
  reaches suppliers; rejecting no longer overwrites the supplier's notes.
- A business cannot see or buy its own listings on the marketplace.
- `memberships` user-scope is SELECT-only.

#### Fixed — concurrency

- Double checkout creates one set of orders (basket rows locked).
- Concurrent confirmations commit stock once (compare-and-set status); stock cannot go
  negative and only the assigned supplier's products move.
- An RFQ can be awarded to one quotation only; accepting on a cancelled RFQ is refused.
- An order is invoiced once; concurrent payments are not lost (row locks).

#### Added

- Migration `20260926120000_integrity_and_access_hardening`: the policies above, CHECK
  constraints (non-negative money and stock, positive quantities, invoice never
  overpaid), fulfilment keyed per (order, supplier), indexes on
  `order_lines.product_id` and `invoices.order_id`, and removal of pre-existing
  `updatedAt` default drift.
- `src/app.setup.ts` — one HTTP pipeline for `main.ts` and the e2e suite.
- `test/harness.ts`, `test/trade.e2e-spec.ts`, rewritten `test/isolation.e2e-spec.ts`.
- `TRUST_PROXY_HOPS` config; integer env settings validated at boot.
- DTO ceilings for money/quantities/ids (`src/common/limits.ts`); money to 2dp.
- CI: schema-vs-migrations drift gate.

#### Changed

- Platform metrics trend aggregated in SQL; RFQ auto-invite grouped in SQL.
- Authz grant cache bounded; error logs omit query strings; P2034 → 409.
- Seed syncs template roles exactly (revocations apply) and bumps holders' permsVersion.
- Deterministic pagination (id tie-breaker) on every list.
- `prisma` and `dotenv` are runtime dependencies (the image runs migrations); Prisma
  7.10, Nest 11.2 (in-range); unused passport packages removed; production advisories
  44 → 3 (all inside the Prisma CLI, unreachable — see ROADMAP §2).
- Removed the Nest "Hello World" scaffold at `GET /`.

### Admin-only provisioning — 2026-09-13

Closes the marketplace. Propanet is not a product anyone signs up for: a company asks
for access, a person at Propanet decides, and that person creates the business and its
logins. This release removes self-serve registration entirely and moves account
administration to the staff plane where it belongs.

**Decision recorded here:** the account record — which business exists, who may sign in
for it, and with what role — is Propanet's own relationship, not the customer's data.
That is why staff writes to it need no `SupportAccessGrant`, and why the tenant plane
has no endpoint for any of it (backend CLAUDE.md rule 13).

#### Added

- **`PlatformProvisioningService`** ([src/platform/platform-provisioning.service.ts](src/platform/platform-provisioning.service.ts))
  — `POST /platform/v1/businesses` creates a business, its first user and that user's
  Owner role in one transaction; `GET|POST /platform/v1/businesses/:id/users` and
  `PATCH /platform/v1/users/:membershipId` administer a business's people (rename,
  re-role, suspend, reset password). Roles are **replaced**, not appended, so a role can
  be taken away; any change bumps `permsVersion`, which kills outstanding tokens on
  their next request.
- **`PlatformDbService.withProvisioning()`** — the platform actor plus one tenant
  scope, for the account record Propanet owns outright. Deliberately separate from
  `withSupportGrant()`: that is consent to touch a customer's own data and is
  time-boxed; this is Propanet writing the row that makes the customer exist. Its only
  caller is the provisioning service.
- **Propanet staff accounts in the console** ([src/platform/platform-employees.service.ts](src/platform/platform-employees.service.ts))
  — `GET|POST /platform/v1/employees`, `PATCH /platform/v1/employees/:id`, behind a new
  `platform.employee.manage` held by Platform Admin alone. The FIRST account is still
  `yarn staff:create`: a bootstrap endpoint that hands out an admin while the table is
  empty is a race with whoever finds the deployment first. A staff member cannot suspend
  their own account.
- **Access requests** ([src/platform/access-requests.service.ts](src/platform/access-requests.service.ts))
  — `POST /access-requests` is the public contact form, the only unauthenticated write
  in the system (throttled to 5/hour, every field length-capped). It records a lead and
  grants nothing. Staff triage it at `GET|PATCH /platform/v1/access-requests`, and
  onboarding a business from one closes it out as approved with the business it produced.
  The new `access_requests` table carries its own RLS — public INSERT, staff-only
  SELECT/UPDATE — so prospect contact details are unreadable from a tenant context.
- **Generated passwords** — every account is created with a random one, returned in the
  creating response exactly once and stored only as a bcrypt hash. Staff never choose or
  read a password; losing it means issuing a new one.
- **`User.name`** — optional, entered by the staff member who creates the login.
- **New permissions** — `platform.business.create` and `platform.user.manage` (Platform
  Admin + Operations, because onboarding is Operations' job while suspending a customer
  stays with Platform Admin), `platform.employee.manage` (Platform Admin).

#### Fixed

- **Staff could read a membership but not its roles.** `membership_roles` had no
  platform policy and `roles` admitted only NULL-business templates, so every
  cross-tenant read of "who can act for this business" came back with an empty role
  list — including the existing `GET /platform/v1/businesses/:id`. Both tables now
  carry a `platform_read` SELECT policy. Writes are untouched: the tenant `WITH CHECK`
  still demands a business scope, which on the staff plane only `withProvisioning()`
  sets. (Latent, never observed — nothing has run against a live database yet.)

#### Removed

- **`POST /auth/register`** and **`POST /api/v1/businesses`** — self-serve account and
  business creation. Both routes are gone, not merely guarded.
- **`POST /api/v1/memberships`** and **`POST /api/v1/memberships/:id/roles`** — a
  business can list its team (`membership.read`) and nothing more.
- **`membership.add` / `membership.manage_roles`** permissions, with a prune step in the
  seed so the retired rows are deleted rather than left to imply an authority nothing
  grants.

### Marketplace, trade documents, platform plane & production hardening — 2026-09-13

Completes the domain: an anonymised marketplace, the full RFQ → quotation → purchase
order chain, billing, reporting, Propanet's own staff runtime, and the operational
pieces the service needed before it could be deployed at all.

**Product model decided in this release:** Propanet is the **merchant of record**. A
buyer shops one Propanet catalogue and never learns which supplier fulfils an order.
That is enforced in two layers — RLS decides which *rows* a caller reaches, and
service-layer `select` whitelisting decides which *columns* come back — and is the
reason `supplierBusinessId` is stripped from every buyer-facing response.

#### Added

- **Marketplace catalogue** ([src/catalog](src/catalog)) — `GET /api/v1/catalog`
  with search, category facet, price band, in-stock filter and sort. Cross-tenant by
  a new `marketplace_read` RLS policy on `products`, keyed on a single
  platform-computed `listed` column. Supplier identity is absent from the response
  shape entirely.
- **Product listing lifecycle** — `Product.status` (the seller's intent) and
  `Product.listed` (the platform's verdict) as deliberately separate columns, with
  the rule itself in one place ([src/products/listing.ts](src/products/listing.ts))
  and a dedicated `product.publish` permission. Suspending a seller hides its
  catalogue without destroying what it had published, so reinstating restores exactly
  that.
- **Buyer procurement** ([src/procurement](src/procurement)) — the server-side
  replenishment list and basket, priced against live catalogue state on every read.
- **Cross-tenant trade documents** — `Rfq`, `RfqLine`, `RfqInvitation`, `Quotation`,
  `QuotationLine`, `Order`, `OrderLine`, `OrderEvent`, `Invoice`. Each carries
  `buyer_business_id` + `supplier_business_id` with an either-side RLS policy;
  anything private to one side lives in its own single-tenant side table
  (`OrderBuyerNote`, `OrderFulfillment`).
- **Order lifecycle as data** ([src/orders/order-lifecycle.ts](src/orders/order-lifecycle.ts))
  — which status may follow which, AND which party may make the move, in one
  reviewable table. Stock is committed on CONFIRMED and released on a cancellation
  after that point.
- **RFQ → quotation → order chain** ([src/rfqs](src/rfqs), [src/quotations](src/quotations))
  — buyer raises, Propanet auto-routes to suppliers who stock the category,
  suppliers quote, buyer accepts, and the accepted quotation becomes a purchase order
  in the same transaction that rejects the others.
- **Checkout** ([src/orders](src/orders)) — basket to submitted orders, split one per
  supplier because a two-party document cannot have three parties.
- **Billing** ([src/invoices](src/invoices)) — Propanet-raised invoices, partial
  payments, void-and-reissue rather than edit, and an idempotent overdue sweep.
- **Reporting** ([src/reports](src/reports)) — tenant-facing spend/revenue analytics,
  aggregated in the database, with a like-for-like previous-period comparison.
- **Platform (staff) runtime** ([src/platform](src/platform)) — employee login on its
  own token audience, platform RBAC with its own permission catalogue, cross-tenant
  oversight of businesses/catalogue/orders, order routing (the ASSIGNED step), and
  platform metrics.
- **Support access enforcement** — the `SupportAccessGrant` flow is now real:
  time-boxed, ticket-coded, read-only by default, re-checked on every act-as call,
  and written into the **tenant's own** audit feed as `actor_type=employee` with
  `on_behalf_of` set. This is the only path by which staff reach a tenant's records.
- **Two DB access planes** ([src/tenant](src/tenant)) — `PlatformDbService` alongside
  `TenantDbService`: `withPlatform()` for cross-tenant SELECT, `withSupportGrant()`
  for acting inside one tenant, `runAsSystem()` for Propanet's own automated routing.
  There is deliberately no third option.
- **Business profile** — trading details on the tenant root, with capability and
  standing readable but NOT writable by the tenant (those are platform actions).
- **Operational readiness** — `/health/live` and `/health/ready` (liveness
  deliberately does not touch the database, so a DB blip cannot cause a crash loop);
  a global exception filter that maps Prisma errors and lets nothing internal reach a
  client; request-id propagation and structured access logging; `enableShutdownHooks`
  so a rolling deploy drains rather than severs in-flight transactions.
- **Deployment** — multi-stage `Dockerfile` (non-root, tini as PID 1 so SIGTERM
  actually reaches Node), `docker-compose.yml` including Postgres, and a GitHub
  Actions pipeline that runs lint, build, unit tests, migrations, the seed, **`check:rls`
  and the isolation e2e suite against a real Postgres as the unprivileged app role**.
- **Staff provisioning** ([scripts/create-staff.ts](scripts/create-staff.ts)) —
  `yarn staff:create`. There is no staff registration endpoint and should not be.
- **Money arithmetic in one place** ([src/common/money.ts](src/common/money.ts)) and
  sequence-backed document references ([src/common/references.ts](src/common/references.ts)).
- **Tests** — 41 unit tests (up from 15), covering the order lifecycle table, the
  listing invariant and money rounding.

#### Changed

- **`check:rls` understands three table shapes** ([scripts/check-rls.ts](scripts/check-rls.ts))
  — single-tenant (`business_id`), two-party (both party columns, checked for BOTH so
  renaming one away and silently losing half the either-side policy fails the build),
  and buyer-owned (`rfqs` / `rfq_lines`, where the counterparty reaches the row only
  through an `rfq_invitations` join and there is no supplier column to check).
- **Config validation is stricter in production** — boot fails fast on a JWT secret
  under 32 characters or an unset `CORS_ORIGINS`, rather than starting insecure.
- Seed extended to 27 tenant permissions / 6 role templates plus a separate platform
  catalogue of 9 permissions / 4 staff roles. Warehouse deliberately lacks
  `product.publish`: correcting stock is routine, changing what the market sees is not.

#### Fixed

- **`start:prod` pointed at `dist/main`, but the build emits `dist/src/main.js`** —
  the first production start would have failed immediately with MODULE_NOT_FOUND.
- **`round2` was silently losing a cent.** `Math.round(value * 100) / 100` returns
  8.16 for 8.165, because the value is held as 8.16499999999999915; nudging by
  `Number.EPSILON` does not fix it either, since EPSILON is the gap between
  representable numbers near 1 and the gap near 8 is eight times larger. Rounding now
  shifts the decimal exponent through the number's string form. Caught by a test
  written against the intended behaviour.
- Removed a stray empty `docker` file that occupied the name a real Docker asset
  needed.

#### Security

- The marketplace policy admits **rows**, not columns, so buyer-facing services
  whitelist columns explicitly. `CatalogService`, `toBuyerOrder` and the quotation and
  invoice serializers are the anonymity boundary and are documented as such.
- Staff hold cross-tenant **read** by policy. Every staff **write** to a tenant's own
  records requires an active, non-expired, write-enabled support grant, re-checked per
  call. The exceptions are documents Propanet owns the relationship for — orders,
  invoices, RFQ invitations, and the `listed` flag that follows from a business's
  standing — and each of those is audited as an employee action.
- Buyers have no cross-tenant read on `businesses`, so a supplier's identity cannot be
  resolved even if an id were ever to leak into a response.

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
