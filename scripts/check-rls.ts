/**
 * check:rls — fails the build if tenant isolation could silently regress.
 *
 * Rule (docs/architecture/identity-and-tenancy.md): every business-scoped table
 * must have row-level security ENABLED *and* FORCED, and carry at least one policy.
 * A table is "business-scoped" if it has a `business_id` column. The tenant-root
 * table `businesses` has no such column but must also be protected, so it is checked
 * explicitly.
 *
 * Run: `yarn check:rls` (reads DATABASE_URL). Exit code 1 on any violation.
 */
import 'dotenv/config';
import { Client } from 'pg';

// Tenant-root tables that must have forced RLS despite having no business_id column.
const ROOT_TABLES_REQUIRING_RLS = ['businesses'];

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
  'support_access_grants',
  '_prisma_migrations',
]);

type TableRls = {
  table: string;
  hasBusinessId: boolean;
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
      const mustHaveRls =
        t.hasBusinessId || ROOT_TABLES_REQUIRING_RLS.includes(t.table);

      if (!mustHaveRls) {
        // Sanity: flag any table without business_id that we haven't consciously
        // classified as non-tenant — that's usually a forgotten business_id column.
        if (!KNOWN_NON_TENANT_TABLES.has(t.table)) {
          violations.push(
            `${t.table}: no business_id and not in the known non-tenant allowlist — ` +
              `add business_id + RLS, or add it to KNOWN_NON_TENANT_TABLES with a reason.`,
          );
        }
        continue;
      }

      if (!t.rlsEnabled) violations.push(`${t.table}: RLS not ENABLED.`);
      if (!t.rlsForced) violations.push(`${t.table}: RLS not FORCED.`);
      if (t.policyCount === 0) violations.push(`${t.table}: no RLS policy defined.`);
    }

    if (violations.length > 0) {
      console.error('check:rls FAILED — tenant isolation gaps:\n');
      for (const v of violations) console.error(`  ✗ ${v}`);
      console.error(
        `\n${violations.length} violation(s). Every business-scoped table needs forced RLS.`,
      );
      process.exit(1);
    }

    const protectedCount = rows.filter(
      (t) => t.hasBusinessId || ROOT_TABLES_REQUIRING_RLS.includes(t.table),
    ).length;
    console.log(`check:rls OK — ${protectedCount} tenant table(s) forced + policied.`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('check:rls — unexpected error:', err);
  process.exit(1);
});
