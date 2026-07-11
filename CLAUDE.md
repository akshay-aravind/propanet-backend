# Propanet Backend Engineering Guide

Backend for **Propanet**, a B2B procurement platform. The codebase is early-stage today
(single-tenant, two Prisma models, one auth flow) but every decision should be made as if this
is heading toward an enterprise-grade **multi-tenant** SaaS platform — because it is. Treat this
as production software, not a prototype or coding exercise.

Prioritize, in this order when they conflict: **security → correctness → maintainability →
performance → speed of delivery**.

---

## Current State (read this before assuming anything)

This section reflects what actually exists in the repo today — check it before reaching for
patterns described later in this file that are aspirational/future.

- **Stack**: NestJS 11, Prisma 7 (with `@prisma/adapter-pg` driver adapter), PostgreSQL, JWT auth
  (`@nestjs/jwt` + `passport-local`), `bcrypt` for hashing, `class-validator` for DTOs.
- **Package manager**: Yarn (`yarn.lock` present) — use `yarn`, not `npm`.
- **Modules**: [`src/prisma`](src/prisma), [`src/users`](src/users), [`src/products`](src/products),
  [`src/auth`](src/auth). `ProductsController` is currently an empty stub.
- **No multi-tenancy yet**: `User` and `Product` models have no `tenantId` or org-scoping of any
  kind. Do not assume tenant isolation exists in the DB or in query filters — it will need to be
  designed deliberately when the first tenant-scoped feature is built (see Multi-Tenancy below).
- **No RBAC yet**: `user_type` is a plain string column on `User`, not a roles/permissions system.
- **No caching, queues, or background jobs yet**: Redis and BullMQ are not installed. Don't
  reference them as if they exist — see Caching/Background Jobs sections for when to introduce them.
- **Known inconsistency to be aware of**: [auth.service.ts](src/auth/auth.service.ts) reads/writes
  a `refreshToken` field on `User`, and [users.service.ts](src/users/users.service.ts) selects a
  `name` field, but neither field exists on the `User` model in
  [schema.prisma](prisma/schema.prisma) (it has `firstname`/`lastname`/`fullname` instead). This
  will throw a Prisma validation error at runtime. Flag this to the user rather than silently
  "fixing" it in an unrelated change — confirm which is correct (add the migration, or fix the
  code) before touching it.

---

## Core Principles

- Never optimize for writing less code — optimize for long-term maintainability.
- Avoid shortcuts that introduce technical debt; no half-finished implementations.
- Prefer explicit code over clever code.
- Follow SOLID principles where they add clarity; prefer composition over inheritance.
- Keep modules loosely coupled and independently testable.

---

## Architecture

NestJS modular architecture. Business logic stays independent of framework-specific concerns
wherever practical.

- **Controllers**: thin. They receive requests, validate input (via DTOs), delegate to services,
  and shape the response. No database or business logic in controllers.
- **Services**: own all business logic and all database access (via `PrismaService`).
- **Modules**: one per domain (`users`, `products`, `auth`, …), each exporting only what other
  modules need.

### Multi-Tenancy (design before implementing)

The platform must eventually support platform admins, multiple tenants with isolated data, and
per-tenant buyer/supplier workflows. When any tenant-scoped feature is introduced:

- Decide the isolation strategy explicitly (shared schema with a `tenantId` column + row-level
  scoping is the default assumption unless there's a reason otherwise) and get alignment before
  writing migrations.
- Every tenant-scoped query must filter by tenant at the service layer — never rely on the
  frontend or controller to enforce this.
  New tables should be designed with future tenant-scoping in mind even if not wired up yet.

---

## Database & Prisma

- Prisma (`prisma/schema.prisma`) is the primary ORM, used via the `@prisma/adapter-pg` driver
  adapter (see [`PrismaService`](src/prisma/prisma.service.ts)) — `DATABASE_URL` env var is
  required.
- Design schema changes before implementing: understand how a new table/relation fits the overall
  domain model, not just the immediate feature.
- Normalize by default; only denormalize for a measured performance reason.
- Add indexes for columns used in frequent lookups/filters (e.g. `email` is already `@unique`,
  which implies an index).
- Use Prisma for CRUD, relations, pagination, and transactions (`$transaction`, as already used in
  [`users.service.ts`](src/users/users.service.ts) for count+fetch). Drop to raw SQL only when it's
  meaningfully more efficient, and say why in the PR/commit when you do.
- Migrations live in `prisma/migrations/` — run `npx prisma migrate dev` for schema changes in
  development. Keep migrations reversible where possible.

---

## API Design

- REST conventions, plural noun resources: `GET /users`, `POST /users`, `GET /users/:id`,
  `PATCH /users/:id`, `DELETE /users/:id`. Avoid action-style endpoints unless there's no
  reasonable resource modeling (auth `login`/`logout` is an accepted exception).
- Validate `body`, `query`, and `params` via DTOs (`class-validator`) before any business logic
  runs — see [`CreateUserDto`](src/users/dto/createUser.dto.ts) and
  [`GetUsersQueryDto`](src/users/dto/getuser.dto.ts) for the existing pattern.
- Never trust client input, including IDs and pagination bounds — the existing pattern of clamping
  `page`/`limit` in `UsersService.getUsers` is the standard to follow for all list endpoints.

---

## Error Handling

- Never leak internal errors, stack traces, or DB error details to the client. Catch known Prisma
  error codes (e.g. `P2002` for unique constraint violations) and translate them to the right
  Nest HTTP exception (`ConflictException`, `NotFoundException`, etc.) as already done in
  `UsersService`.
- Unexpected errors should be logged server-side and returned as a generic `InternalServerErrorException`.
- Business validation failures should throw explicit, specific exceptions — not generic 500s.

---

## Security

- Assume every endpoint is public unless explicitly guarded — apply auth guards deliberately, not
  by omission.
- Hash passwords with `bcrypt` (already the pattern); never store or log plaintext passwords,
  tokens, or secrets.
- Auth uses short-lived access tokens + longer-lived refresh tokens (hashed at rest), per
  [`auth.service.ts`](src/auth/auth.service.ts). Follow this pattern for any new auth flow.
- Return identical, generic errors for "user not found" vs "wrong password" to prevent user
  enumeration (already the pattern in `AuthService.login` — keep it).
- Authorization checks belong in services, not just guards/controllers — never rely solely on the
  frontend to restrict access.
- Never expose internal DB IDs or fields where inappropriate; use `select` to whitelist returned
  fields (already the pattern — see the `select` blocks in `UsersService`).

---

## Performance

- Avoid N+1 queries; use Prisma `include`/`select` deliberately.
- Select only the fields actually needed in the response.
- Paginate all list endpoints (cap `limit`, as already done for `GET /users`).
- Don't introduce caching until a real bottleneck is identified and measured.

---

## Transactions

Whenever multiple writes must succeed or fail together, wrap them in `prisma.$transaction`. Never
leave a partially-completed multi-step write.

---

## Caching & Background Jobs (not yet in this repo)

Not currently installed — don't assume Redis or BullMQ exist until they're added.

- **Caching**: introduce Redis only once a specific, measured performance need exists. Use it for
  sessions, rate limiting, and frequently-read/rarely-changed data. Avoid caching mutable business
  data unless invalidation is well understood.
- **Background jobs**: any long-running operation (emails, notifications, file processing,
  reports, sync jobs) should not run inline in a request handler. When these are needed, introduce
  BullMQ rather than firing them synchronously.

---

## Logging

- No `console.log` in application code. Use Nest's built-in `Logger` (or a structured logger) once
  logging needs grow beyond that.
- Log errors, warnings, and significant business events (user created, login, etc.).
- Never log passwords, tokens, or other secrets.

---

## Code Quality

- Small functions, descriptive names, shallow nesting.
- Extract and reuse logic instead of duplicating it.
- Comments explain *why*, not *what* — the existing service files already follow this (see the
  inline comments in `AuthService`/`UsersService` explaining security rationale); keep new code
  consistent with that level of comment density, not more.
- Formatting is enforced via Prettier (`.prettierrc`: single quotes, trailing commas) and ESLint
  (`eslint.config.mjs`) — run `yarn lint` / `yarn format` rather than hand-formatting.

---

## Dependencies

Before adding a dependency, check it's actively maintained and has real adoption, and be able to
justify why it's needed over what's already installed. Prefer fewer dependencies.

---

## Testing

- Structure services for dependency injection so they're easy to unit test in isolation from
  Nest's HTTP layer (constructor-injected `PrismaService`, as already done).
- Unit tests: `yarn test`. E2e tests: `yarn test:e2e` (config in `test/jest-e2e.json`).

---

## Decision-Making Checklist

Before implementing a non-trivial feature, check:

- Is this scalable and will it still make sense in two years?
- Is this secure — has authorization been checked at the service layer?
- Is there a simpler design that meets the actual requirement?
- Does this introduce technical debt, and if so, is it justified and called out?

If uncertain, state the trade-off and ask rather than guessing.

---

## Working Conventions for AI-Assisted Changes

- Think like a senior backend engineer on this codebase, not a code generator.
- Match existing conventions in the file/module you're editing over introducing new patterns.
- Don't rewrite unrelated files or add abstractions the current task doesn't need.
- Keep changes scoped to what was asked.
- If requirements are ambiguous — especially anything touching auth, tenant isolation, or schema
  changes — ask before assuming.
