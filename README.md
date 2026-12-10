# Propanet API

NestJS + Prisma + PostgreSQL backend for Propanet, a closed B2B wholesale marketplace where
Propanet is the merchant of record. Multi-tenant with forced row-level security; see
[CLAUDE.md](CLAUDE.md) for the rules and
[docs/architecture/identity-and-tenancy.md](docs/architecture/identity-and-tenancy.md) for the
design. Done/pending work: [CHANGELOG.md](CHANGELOG.md) · [docs/ROADMAP.md](docs/ROADMAP.md).

## Requirements

Node 22+, Yarn 1, Docker (for Postgres 16).

## First-time setup

```bash
yarn
cp .env.example .env            # then fill in the CHANGE_ME values

docker compose up -d db         # Postgres on :5432

# One-time: the unprivileged role the app connects as (NOSUPERUSER, NOBYPASSRLS).
# Use the same password you put in DATABASE_URL.
psql "$MIGRATE_DATABASE_URL" -v app_password=... -v dbname=propanet_db \
     -f prisma/security/roles.sql
# No psql on the host? Run it inside the database container instead:
#   docker exec -i propanet-db psql -U propanet_owner -d propanet_db \
#        -v app_password=... -v dbname=propanet_db < prisma/security/roles.sql

yarn db:migrate:deploy          # schema + RLS policies
yarn db:seed                    # permission catalogue and role templates
yarn check:rls                  # must print "check:rls OK"
yarn staff:create --email you@propanet.ae --role "Platform Admin"   # first staff login only
```

`DATABASE_URL` must point at `propanet_app`; `MIGRATE_DATABASE_URL` at the owner. Running the
app as the owner silently disables tenant isolation — RLS does not bind a superuser.

## Environment

All variables are documented in [.env.example](.env.example). Required: `DATABASE_URL`,
`JWT_SECRET`. In production the API refuses to start with a `JWT_SECRET` under 32 characters
or without `CORS_ORIGINS`. Behind a load balancer set `TRUST_PROXY_HOPS`, or every user shares
one rate limit.

## Running

```bash
yarn start:dev      # http://localhost:4000, watch mode
yarn build && yarn start:prod
docker compose up --build        # API + DB in containers
```

Health: `GET /health/live` (process up), `GET /health/ready` (database reachable).

## Tests

```bash
yarn lint
yarn test           # unit tests
yarn test:e2e       # needs a migrated, seeded database reached as propanet_app
```

Run the e2e suite against a separate database (it creates businesses, users and orders):
create `propanet_test`, run `roles.sql`, `db:migrate:deploy` and `db:seed` against it, and point
both URLs at it for the run. The suite covers sign-in, isolation, RBAC, the marketplace,
checkout, order-lifecycle races, invoicing and RFQ → quotation → order.

## Migrations

`prisma/security/rls.sql` is the canonical source for RLS policies; new policies go there and
into a new migration. Never edit an applied migration. CI fails if `schema.prisma` and the
migration history drift (`prisma migrate diff --exit-code`).
