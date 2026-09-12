# Roadmap & pending work

What is **not yet done**. Read this (and
[architecture/identity-and-tenancy.md](architecture/identity-and-tenancy.md)) before
starting new work, so a change fits the intended shape instead of cutting across it.
Completed work is in [../CHANGELOG.md](../CHANGELOG.md).

Status legend: ⏳ outstanding now · 🔭 deferred (design supports it; build when needed).

---

## 1. Outstanding now (blocks "done" on the current rebuild)

These are runnable steps that could not be executed in the build environment because a
local Postgres was not reachable. Run them against a live database.

- ⏳ **Provision the app DB role** — run [prisma/security/roles.sql](../prisma/security/roles.sql)
  once as a superuser; point `DATABASE_URL` at `propanet_app` and `MIGRATE_DATABASE_URL`
  at the owner (see [.env.example](../.env.example)).
- ⏳ **Apply migrations + seed** — `yarn prisma migrate reset` (drops old dev data),
  then `yarn db:seed`.
- ⏳ **RLS coverage gate** — `yarn check:rls` must pass.
- ⏳ **RLS proof (psql)** — as `propanet_app`, set `app.business_id` to business A and
  confirm `SELECT * FROM products` returns only A's rows; unset it and confirm zero
  rows (fails closed); read B's product id → empty.
- ⏳ **Isolation + RBAC e2e** — `yarn test:e2e` (requires migrated + seeded DB): cross-
  tenant list is empty, cross-tenant GET is 404, a Staff member is denied delete.

## 2. Known simplifications to revisit

Deliberate phase-1 shortcuts that are correct but not final.

- ⏳ **Member invite is immediate-ACTIVE.** `POST /api/v1/memberships` adds an existing
  user straight to `ACTIVE` with no accept handshake. Add an `INVITED → ACTIVE` accept
  flow (and invites for users who have not registered yet — today the email must
  already have an account).
- ⏳ **Single JWT secret across audiences.** Audiences are verified strictly, but split
  the signing secret per audience (identity / api / platform) as hardening.
- ⏳ **Grant cache is in-process.** Fine for one instance; move to a shared/invalidatable
  store before running multiple API instances, or the `permsVersion` bump won't reach
  every node.
- ⏳ **No business `list`/`get` for a member yet.** Only onboarding `create` exists on
  `businesses`; add tenant-scoped reads when the UI needs them.
- ⏳ **`user_type` / profile fields** from the old `User` model were dropped. Reintroduce
  as a `user_profiles` table if product needs them (do not re-add to identity `users`).

## 3. Deferred architecture (build when the feature needs it)

Everything below is anticipated by the current schema/seams — do not retrofit the core
to add it; slot it into the existing shape.

- 🔭 **Platform/staff runtime** — `SupportAccessGrant` enforcement (time-boxed,
  ticket-coded, audited impersonation), platform login + MFA, the admin app. Tables
  exist; the flow does not. Never give staff a `Membership`.
- 🔭 **Attribute scope (layer 2) in anger** — the `scope` column and `can()` predicates
  exist; wire real `approvalLimit` / `warehouses` / `costCenters` into procurement.
- 🔭 **Policy engine (layer 3)** — separation of duties (raiser ≠ approver), approval
  chains, delegation. Compose with `can()`, evaluated in-process.
- 🔭 **Cross-tenant trade documents** — `TradingRelationship` + RFQ / quotation /
  purchase order, each owned by TWO businesses with an either-side RLS policy; anything
  private to one side goes in a separate side table. Never add a private field to a
  shared trade doc.
- 🔭 **Service accounts** — machine identities (ERP / marketplace) as OAuth
  client-credentials principals with their own grants; audited as
  `actor_type = service_account`. Not "a user with an API key".
- 🔭 **Business hierarchy** — `Business.parentId` exists but is unused; wire subsidiary
  roll-ups when enterprises with subsidiaries arrive.
- 🔭 **Multi-cluster placement** — a `business_placement(business_id, cluster)` map so a
  large/region-restricted tenant can move to a dedicated database without app changes.
- 🔭 **Per-tenant SSO federation** — OIDC/PKCE against a customer realm, SAML/OIDC by
  verified email domain; RS256 + key rotation. The token-exchange shape already
  supports it as an integration layer.

---

When you finish an item, move it into [../CHANGELOG.md](../CHANGELOG.md) and delete it
here.
