/**
 * Seeds global reference data: the permission catalogue and the system role templates
 * (businessId = null). New permissions are added HERE — never as string literals in
 * application code.
 *
 * IMPORTANT: template rows have business_id = NULL, which the RLS WITH CHECK clauses
 * forbid for the app role. This seed must therefore run with a role that BYPASSES RLS
 * (a superuser, or the migration owner granted BYPASSRLS). It reads MIGRATE_DATABASE_URL
 * if set, else DATABASE_URL. See prisma/security/roles.sql and the identity doc.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

// ── Permission catalogue ──────────────────────────────────────────────────────
const PERMISSIONS: { code: string; module: string; description: string }[] = [
  // product
  { code: 'product.create', module: 'product', description: 'Create products' },
  { code: 'product.read', module: 'product', description: 'View products' },
  { code: 'product.update', module: 'product', description: 'Edit products' },
  { code: 'product.delete', module: 'product', description: 'Delete products' },
  // membership / team
  { code: 'membership.add', module: 'membership', description: 'Add members to the business' },
  { code: 'membership.read', module: 'membership', description: 'View members' },
  { code: 'membership.manage_roles', module: 'membership', description: 'Assign roles to members' },
  // role
  { code: 'role.read', module: 'role', description: 'View roles' },
  { code: 'role.manage', module: 'role', description: 'Create/edit business roles' },
  // order (placeholders — endpoints land in a later phase)
  { code: 'order.create', module: 'order', description: 'Raise purchase requests/orders' },
  { code: 'order.read', module: 'order', description: 'View orders' },
  { code: 'order.approve', module: 'order', description: 'Approve orders' },
];

const ALL = PERMISSIONS.map((p) => p.code);

// ── System role templates → permission codes ────────────────────────────────────
const ROLE_TEMPLATES: Record<string, string[]> = {
  Owner: ALL,
  Admin: [
    'product.create', 'product.read', 'product.update', 'product.delete',
    'membership.add', 'membership.read', 'membership.manage_roles',
    'role.read', 'role.manage', 'order.read',
  ],
  'Procurement Manager': [
    'product.create', 'product.read', 'product.update',
    'order.create', 'order.read', 'order.approve',
  ],
  Finance: ['product.read', 'order.read', 'order.approve'],
  Warehouse: ['product.read', 'product.update'],
  Staff: ['product.read', 'order.read'],
};

async function main(): Promise<void> {
  const connectionString =
    process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL not set for seed');

  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter });

  try {
    // Permissions.
    for (const p of PERMISSIONS) {
      await prisma.permission.upsert({
        where: { code: p.code },
        create: p,
        update: { module: p.module, description: p.description },
      });
    }

    // Role templates + their permission grants.
    for (const [name, codes] of Object.entries(ROLE_TEMPLATES)) {
      const existing = await prisma.role.findFirst({
        where: { name, businessId: null },
        select: { id: true },
      });

      const role =
        existing ??
        (await prisma.role.create({
          data: { name, businessId: null, isTemplate: true },
          select: { id: true },
        }));

      for (const code of codes) {
        await prisma.rolePermission.upsert({
          where: { roleId_permissionCode: { roleId: role.id, permissionCode: code } },
          create: { roleId: role.id, permissionCode: code, businessId: null },
          update: {},
        });
      }
    }

    // eslint-disable-next-line no-console
    console.log(
      `Seed complete: ${PERMISSIONS.length} permissions, ${Object.keys(ROLE_TEMPLATES).length} role templates.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Seed failed:', err);
  process.exit(1);
});
