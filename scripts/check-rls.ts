/**
 * check:rls — fails the build if tenant isolation could silently regress.
 *
 * Rule (docs/architecture/identity-and-tenancy.md): every business-scoped table
 * must have row-level security ENABLED *and* FORCED, and carry at least one policy.
 *
 * A table must be policied if it is any of:
 *   * SINGLE-TENANT  — it has a `business_id` column;
 *   * BUYER-OWNED    — keyed by `buyer_business_id` (orders, invoices, requests);
 *   * SUPPLIER-OWNED — keyed by `supplier_business_id` (quotations to Propanet);
 *   * TWO-PARTY      — carries both party columns and admits either side;
 *   * PLATFORM-OWNED — Propanet's catalogue, sourcing records and work queue;
 *   * TENANT-ROOT    — `businesses` itself, which keys isolation off its own id.
 *
 * Party columns are checked too. A two-party table must keep both (losing one would
 * silently widen its either-side policy), and a buyer-owned document must NOT carry
 * a supplier column: Propanet is the merchant of record, and the supplier behind a
 * sale is recorded on the purchase order, never on anything the buyer can read.
 *
 * Run: `yarn check:rls` (reads DATABASE_URL). Exit code 1 on any violation.
 */
import 'dotenv/config';
import { Client } from 'pg';

// Tenant-root tables that must have forced RLS despite having no business_id column.
const ROOT_TABLES_REQUIRING_RLS = ['businesses'];

// The one table a buyer and a supplier both read: an invitation names the invited
// supplier to itself and belongs to the buyer's request. It carries both party
// columns and its policy admits either side — see prisma/security/rls.sql.
const TWO_PARTY_TABLES = new Set(['rfq_invitations']);

// Documents owned by the BUYER, keyed by `buyer_business_id`: Propanet's sale to the
// buyer (orders, invoices) and the buyer's own requests. Propanet is the merchant of
// record, so these must never carry a supplier column — which supplier fulfils an
// order lives on its purchase order. This gate fails the build if one reappears.
// (An RFQ is readable by an invited supplier through `rfq_invitations`, not through
// any column on the RFQ.)
const BUYER_OWNED_TABLES = new Set([
  'rfqs',
  'rfq_lines',
  'orders',
  'order_lines',
  'order_events',
  'order_price_revisions',
  'order_price_revision_lines',
  'invoices',
  'order_reviews',
]);

// Documents owned by the SUPPLIER, keyed by `supplier_business_id`: a supplier's
// quotation to Propanet. The buyer id stays on the row for Propanet's own joins; the
// policy admits only the supplier (and staff).
const SUPPLIER_OWNED_TABLES = new Set(['quotations', 'quotation_lines']);

// Propanet's own tables: its catalogue, its sourcing and pricing records, and the
// background-work queue. No business_id — no tenant owns them — but each must still
// have forced RLS, so that a tenant context reads only what a policy grants (listed
// catalogue products) and nothing of the rest (which supplier, at what cost).
const PLATFORM_OWNED_TABLES = new Set([
  'catalog_products',
  'catalog_product_sourcing',
  'catalog_offer_prices',
  'order_line_allocations',
  'buyer_quote_sources',
  'buyer_quote_line_sources',
  'pending_work',
]);

// Presence, not nullability, is what this gate checks.
const PARTY_COLUMNS = ['buyer_business_id', 'supplier_business_id'] as const;

// Tables that legitimately have no business_id and are NOT business-scoped
// (identity plane / global reference data). Documented so the check stays honest.
const KNOWN_NON_TENANT_TABLES = new Set([
  'users',
  'sessions',
  'permissions',
  'employees',
  'platform_roles',
  'platform_permissions',
  'platform_role_permissions',
  'employee_roles',
  // Platform-plane, and policied on its own terms: a prospect who has not been
  // onboarded yet belongs to no tenant, so there is no business_id to scope by.
  // Its policies (public INSERT, staff-only read) live in rls.sql regardless.
  'access_requests',
  '_prisma_migrations',
]);

type TableRls = {
  table: string;
  hasBusinessId: boolean;
  partyColumns: string[];
  rlsEnabled: boolean;
  rlsForced: boolean;
  policyCount: number;
};

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('check:rls — DATABASE_URL is not set.');
    process.exit(1);
  }

  const client = new Client({ connectionString });
  await client.connect();

  try {
    const { rows } = await client.query<TableRls>(
      `
      SELECT
        c.relname AS table,
        EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = 'public'
            AND col.table_name = c.relname
            AND col.column_name = 'business_id'
        ) AS "hasBusinessId",
        COALESCE((
          SELECT array_agg(col.column_name::text)
          FROM information_schema.columns col
          WHERE col.table_schema = 'public'
            AND col.table_name = c.relname
            AND col.column_name IN ('buyer_business_id', 'supplier_business_id')
        ), ARRAY[]::text[]) AS "partyColumns",
        c.relrowsecurity  AS "rlsEnabled",
        c.relforcerowsecurity AS "rlsForced",
        (SELECT count(*)::int FROM pg_policies p
           WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS "policyCount"
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY c.relname
      `,
    );

    const violations: string[] = [];

    for (const t of rows) {
      const isTwoParty = TWO_PARTY_TABLES.has(t.table);
      const isBuyerOwned = BUYER_OWNED_TABLES.has(t.table);
      const isSupplierOwned = SUPPLIER_OWNED_TABLES.has(t.table);
      const mustHaveRls =
        t.hasBusinessId ||
        isTwoParty ||
        isBuyerOwned ||
        isSupplierOwned ||
        PLATFORM_OWNED_TABLES.has(t.table) ||
        ROOT_TABLES_REQUIRING_RLS.includes(t.table);

      if (!mustHaveRls) {
        // Sanity: flag any table without business_id that we haven't consciously
        // classified as non-tenant — that's usually a forgotten business_id column.
        if (!KNOWN_NON_TENANT_TABLES.has(t.table)) {
          violations.push(
            `${t.table}: no business_id and not in the known non-tenant allowlist — ` +
              `add business_id + RLS, declare it in TWO_PARTY_TABLES or ` +
              `BUYER_OWNED_TABLES, or add it to KNOWN_NON_TENANT_TABLES with a reason.`,
          );
        }
        continue;
      }

      if (isTwoParty) {
        // A two-party document must keep BOTH party columns: the either-side policy
        // is only half a policy without them, and losing one silently widens access.
        const missing = PARTY_COLUMNS.filter(
          (col) => !t.partyColumns.includes(col),
        );
        if (missing.length > 0) {
          violations.push(
            `${t.table}: declared two-party but missing ${missing.join(' + ')}.`,
          );
        }
      }

      if (isBuyerOwned && !t.partyColumns.includes('buyer_business_id')) {
        violations.push(
          `${t.table}: declared buyer-owned but has no buyer_business_id.`,
        );
      }
      if (isBuyerOwned && t.partyColumns.includes('supplier_business_id')) {
        violations.push(
          `${t.table}: a buyer-owned document must not carry supplier_business_id — ` +
            `the supplier belongs on its purchase order (Propanet is the merchant of record).`,
        );
      }
      if (
        isSupplierOwned &&
        !t.partyColumns.includes('supplier_business_id')
      ) {
        violations.push(
          `${t.table}: declared supplier-owned but has no supplier_business_id.`,
        );
      }

      if (!t.rlsEnabled) violations.push(`${t.table}: RLS not ENABLED.`);
      if (!t.rlsForced) violations.push(`${t.table}: RLS not FORCED.`);
      if (t.policyCount === 0)
        violations.push(`${t.table}: no RLS policy defined.`);
    }

    if (violations.length > 0) {
      console.error('check:rls FAILED — tenant isolation gaps:\n');
      for (const v of violations) console.error(`  ✗ ${v}`);
      console.error(
        `\n${violations.length} violation(s). Every business-scoped table needs forced RLS.`,
      );
      process.exit(1);
    }

    const count = (set: Set<string>) =>
      rows.filter((t) => set.has(t.table)).length;
    const protectedTables = rows.filter(
      (t) =>
        t.hasBusinessId ||
        TWO_PARTY_TABLES.has(t.table) ||
        BUYER_OWNED_TABLES.has(t.table) ||
        SUPPLIER_OWNED_TABLES.has(t.table) ||
        PLATFORM_OWNED_TABLES.has(t.table) ||
        ROOT_TABLES_REQUIRING_RLS.includes(t.table),
    );
    console.log(
      `check:rls OK — ${protectedTables.length} table(s) forced + policied ` +
        `(${count(BUYER_OWNED_TABLES)} buyer-owned, ` +
        `${count(SUPPLIER_OWNED_TABLES)} supplier-owned, ` +
        `${count(TWO_PARTY_TABLES)} two-party, ` +
        `${count(PLATFORM_OWNED_TABLES)} platform-owned).`,
    );
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('check:rls — unexpected error:', err);
  process.exit(1);
});
