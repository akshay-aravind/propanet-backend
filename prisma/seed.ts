/**
 * Seeds global reference data: the tenant permission catalogue and system role
 * templates, plus the platform (staff) permission catalogue and roles. New
 * permissions are added HERE — never as string literals in application code.
 *
 * IMPORTANT: template rows have business_id = NULL, which the RLS WITH CHECK clauses
 * forbid for the app role. This seed must therefore run with a role that BYPASSES RLS
 * (a superuser, or the migration owner granted BYPASSRLS). It reads MIGRATE_DATABASE_URL
 * if set, else DATABASE_URL. See prisma/security/roles.sql and the identity doc.
 *
 * Idempotent throughout, and EXACT for the templates: re-running after adding a
 * permission grants it, and re-running after removing one from a template revokes it.
 * Template roles are system-owned, so the code below is their definition — a
 * permission left behind in the database after it was taken out of a template here
 * would be authority nobody can see being granted. Business-authored roles are never
 * touched.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

// ── Tenant permission catalogue ───────────────────────────────────────────────
const PERMISSIONS: { code: string; module: string; description: string }[] = [
  // business — the tenant's own profile. Capability and standing are NOT here:
  // those are platform permissions, because a business cannot grant itself the
  // right to sell or lift its own suspension.
  { code: 'business.read', module: 'business', description: 'View the business profile' },
  { code: 'business.update', module: 'business', description: 'Edit the business profile' },

  // product — the seller's own offers to Propanet (price = its cost to Propanet).
  { code: 'product.create', module: 'product', description: 'Ask Propanet to add a product' },
  { code: 'product.read', module: 'product', description: 'View products' },
  { code: 'product.update', module: 'product', description: 'Edit price, stock and terms of assigned products' },
  // Separate from product.update on purpose: correcting stock is routine, committing
  // to sell a product to Propanet at a price is not.
  { code: 'product.publish', module: 'product', description: 'Offer products to Propanet, or withdraw them' },

  // catalog — Propanet's catalogue, as a buyer sees it. Distinct from product.read,
  // which means "see my own products".
  { code: 'catalog.browse', module: 'catalog', description: 'Browse the Propanet catalogue' },

  // procurement — the buyer's saved list and basket.
  { code: 'procurement.manage_list', module: 'procurement', description: 'Manage the replenishment list' },
  { code: 'procurement.manage_cart', module: 'procurement', description: 'Manage the basket' },

  // order
  { code: 'order.create', module: 'order', description: 'Place orders' },
  // Orders for a buyer; Propanet's purchase orders for a seller.
  { code: 'order.read', module: 'order', description: 'View orders and purchase orders' },
  // RESERVED — enforced nowhere yet. It stands for the spend-approval step (product
  // decision D7 in docs/ux-audit.md: who approves, above what limit), and can() already
  // supports the approvalLimit scope it will need. Kept because the role templates
  // below describe that intent; do not gate anything else on it.
  { code: 'order.approve', module: 'order', description: 'Approve orders (reserved: no approval step yet)' },
  { code: 'order.fulfil', module: 'order', description: "Fulfil Propanet's purchase orders (seller)" },
  { code: 'order.cancel', module: 'order', description: 'Cancel orders' },

  // invoice — read-only for tenants; Propanet raises them. Covers both directions of
  // billing: Propanet's invoices to a buyer, and what Propanet owes a seller.
  { code: 'invoice.read', module: 'invoice', description: 'View invoices and payables' },

  // report
  { code: 'report.read', module: 'report', description: 'View reports and analytics' },

  // membership / team — READ ONLY on the tenant plane. Propanet provisions every
  // user and every role (see PlatformProvisioningService); a business can see who
  // its people are, but adding one is a platform action, not a tenant one.
  { code: 'membership.read', module: 'membership', description: 'View members' },

  // role — read only, like membership. `role.manage` was retired: rule 13 makes roles
  // Propanet's to assign, so the authority it named could never exist on this plane.
  { code: 'role.read', module: 'role', description: 'View roles' },
];

const ALL = PERMISSIONS.map((p) => p.code);

// Codes that USED to exist and must be deleted on re-seed. A permission row left
// behind after its route is gone is worse than no row at all: it still shows up in a
// role editor and implies an authority nothing grants. Removing the Permission
// cascades to every role_permissions row that referenced it.
const RETIRED_PERMISSIONS = [
  'membership.add',
  'membership.manage_roles',
  'role.manage',
  // Suppliers archive a product they no longer sell; nothing deletes one.
  'product.delete',
  // Quote requests were retired 2026-11-14: buyers order from the catalogue at the
  // price shown.
  'rfq.create',
  'rfq.read',
  'quotation.create',
  'quotation.read',
  'quotation.decide',
];

// Grouped so the role templates below read as intent rather than as a wall of
// strings, and so adding a permission to a group updates every role that has it.
const BUYING = [
  'catalog.browse',
  'procurement.manage_list',
  'procurement.manage_cart',
  'order.create',
  'order.read',
];

const SELLING = [
  'product.create',
  'product.read',
  'product.update',
  'product.publish',
  'order.read',
  'order.fulfil',
];

// ── System role templates → permission codes ────────────────────────────────────
const ROLE_TEMPLATES: Record<string, string[]> = {
  Owner: ALL,

  Admin: [
    'business.read', 'business.update',
    ...SELLING, ...BUYING,
    'order.approve', 'order.cancel',
    'invoice.read', 'report.read',
    'membership.read',
    'role.read',
  ],

  // The buyer's day job: run the replenishment loop and commit the business to spend.
  'Procurement Manager': [
    'business.read',
    ...BUYING,
    'order.approve',
    'order.cancel',
    'invoice.read',
    'report.read',
  ],

  // Sees the money, moves none of the goods.
  Finance: [
    'business.read',
    'order.read',
    'order.approve',
    'invoice.read',
    'report.read',
  ],

  // Runs the shelves and the pick/pack. Notably WITHOUT product.publish: correcting
  // stock is routine, changing what the market sees is not.
  Warehouse: [
    'product.read',
    'product.update',
    'order.read',
    'order.fulfil',
  ],

  Staff: ['product.read', 'order.read', 'catalog.browse'],
};

// ── Platform (staff) permission catalogue ─────────────────────────────────────
// Entirely separate from the tenant catalogue: separate table, separate roles,
// separate token audience. A tenant permission code can never satisfy a staff route.
const PLATFORM_PERMISSIONS: {
  code: string;
  module: string;
  description: string;
}[] = [
  { code: 'platform.metrics.read', module: 'metrics', description: 'View platform dashboards' },
  { code: 'platform.business.read', module: 'business', description: 'View all businesses' },
  { code: 'platform.business.manage', module: 'business', description: 'Suspend, reinstate, and set capabilities' },
  { code: 'platform.business.create', module: 'business', description: 'Onboard a business and triage access requests' },
  { code: 'platform.user.manage', module: 'user', description: "Create and manage a business's users and their roles" },
  { code: 'platform.employee.manage', module: 'employee', description: 'Create and manage Propanet staff accounts' },
  { code: 'platform.product.read', module: 'product', description: 'View supplier offers and the catalogue, with suppliers named' },
  // Propanet's own products and prices: which offers supply what, and what buyers pay.
  { code: 'platform.catalog.manage', module: 'catalog', description: 'Manage catalogue products, sourcing, selling prices and supplier product requests' },
  { code: 'platform.order.read', module: 'order', description: 'View all orders and purchase orders' },
  { code: 'platform.order.manage', module: 'order', description: 'Route orders, issue purchase orders and move fulfilment' },
  { code: 'platform.invoice.manage', module: 'invoice', description: 'Raise invoices and record payments' },
  { code: 'platform.payable.manage', module: 'payable', description: 'Record supplier invoices and payments to suppliers' },
  { code: 'platform.support.grant', module: 'support', description: 'Open support access and act on a tenant behalf' },
  // The second pair of eyes on write access into a customer's account.
  { code: 'platform.support.approve', module: 'support', description: "Approve another staff member's write grant" },
  { code: 'platform.audit.read', module: 'audit', description: 'Read the cross-tenant audit trail' },
  { code: 'platform.work.manage', module: 'work', description: 'View and retry failed background work' },
];

const PLATFORM_ALL = PLATFORM_PERMISSIONS.map((p) => p.code);

// Staff permissions whose routes no longer exist (quote requests, 2026-11-14).
const RETIRED_PLATFORM_PERMISSIONS = ['platform.rfq.read', 'platform.quote.manage'];

// Staff are not uniformly all-powerful: Support can open a grant but cannot bill,
// Finance can bill but cannot suspend a business.
const PLATFORM_ROLES: Record<string, string[]> = {
  'Platform Admin': PLATFORM_ALL,

  // Onboarding is Operations' job: they take an access request, create the business
  // and hand its first user a password. Suspending an existing customer is not —
  // that stays with Platform Admin.
  Operations: [
    'platform.metrics.read',
    'platform.business.read',
    'platform.business.create',
    'platform.user.manage',
    'platform.product.read',
    'platform.catalog.manage',
    'platform.order.read',
    'platform.order.manage',
    'platform.work.manage',
  ],

  Support: [
    'platform.business.read',
    'platform.product.read',
    'platform.order.read',
    'platform.support.grant',
  ],

  'Platform Finance': [
    'platform.metrics.read',
    'platform.business.read',
    'platform.order.read',
    'platform.invoice.manage',
    'platform.payable.manage',
    'platform.audit.read',
  ],
};

async function main(): Promise<void> {
  const connectionString =
    process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL not set for seed');

  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter });

  try {
    // ── Tenant plane ────────────────────────────────────────────────────────
    for (const p of PERMISSIONS) {
      await prisma.permission.upsert({
        where: { code: p.code },
        create: p,
        update: { module: p.module, description: p.description },
      });
    }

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

      // Deduplicated: the grouped constants above deliberately overlap.
      const wanted = [...new Set(codes)];
      for (const code of wanted) {
        await prisma.rolePermission.upsert({
          where: { roleId_permissionCode: { roleId: role.id, permissionCode: code } },
          create: { roleId: role.id, permissionCode: code, businessId: null },
          update: {},
        });
      }

      const { count: revoked } = await prisma.rolePermission.deleteMany({
        where: { roleId: role.id, permissionCode: { notIn: wanted } },
      });
      if (revoked > 0) {
        // Everyone holding this template must re-derive their grant: bumping
        // permsVersion rejects their outstanding tokens and misses the grant cache.
        const holders = await prisma.membershipRole.findMany({
          where: { roleId: role.id },
          select: { membershipId: true },
        });
        await prisma.membership.updateMany({
          where: { id: { in: holders.map((h) => h.membershipId) } },
          data: { permsVersion: { increment: 1 } },
        });
        // eslint-disable-next-line no-console
        console.log(`Revoked ${revoked} permission(s) from template "${name}".`);
      }
    }

    // Drop permissions whose routes no longer exist. Done after the upserts above
    // so a code that was retired and later reinstated is recreated first, then kept.
    const retired = RETIRED_PERMISSIONS.filter((code) => !ALL.includes(code));
    if (retired.length > 0) {
      const { count } = await prisma.permission.deleteMany({
        where: { code: { in: retired } },
      });
      if (count > 0) {
        // eslint-disable-next-line no-console
        console.log(`Retired ${count} permission(s): ${retired.join(', ')}.`);
      }
    }

    // ── Platform plane ──────────────────────────────────────────────────────
    for (const p of PLATFORM_PERMISSIONS) {
      await prisma.platformPermission.upsert({
        where: { code: p.code },
        create: p,
        update: { module: p.module, description: p.description },
      });
    }

    for (const [name, codes] of Object.entries(PLATFORM_ROLES)) {
      const role = await prisma.platformRole.upsert({
        where: { name },
        create: { name },
        update: {},
        select: { id: true },
      });

      const wanted = [...new Set(codes)];
      for (const code of wanted) {
        await prisma.platformRolePermission.upsert({
          where: {
            roleId_permissionCode: { roleId: role.id, permissionCode: code },
          },
          create: { roleId: role.id, permissionCode: code },
          update: {},
        });
      }
      // Staff permissions are re-read from the database on every platform request,
      // so a revocation here takes effect on the next one with nothing to bump.
      await prisma.platformRolePermission.deleteMany({
        where: { roleId: role.id, permissionCode: { notIn: wanted } },
      });
    }

    // Drop retired staff permissions once no role holds them (the loop above removed
    // every role's grant of a code no longer in its list).
    const retiredPlatform = RETIRED_PLATFORM_PERMISSIONS.filter(
      (code) => !PLATFORM_ALL.includes(code),
    );
    if (retiredPlatform.length > 0) {
      await prisma.platformRolePermission.deleteMany({
        where: { permissionCode: { in: retiredPlatform } },
      });
      const { count } = await prisma.platformPermission.deleteMany({
        where: { code: { in: retiredPlatform } },
      });
      if (count > 0) {
        // eslint-disable-next-line no-console
        console.log(`Retired ${count} platform permission(s): ${retiredPlatform.join(', ')}.`);
      }
    }

    // eslint-disable-next-line no-console
    console.log(
      `Seed complete: ${PERMISSIONS.length} tenant permissions / ` +
        `${Object.keys(ROLE_TEMPLATES).length} role templates, ` +
        `${PLATFORM_PERMISSIONS.length} platform permissions / ` +
        `${Object.keys(PLATFORM_ROLES).length} platform roles.`,
    );
    // eslint-disable-next-line no-console
    console.log(
      'No staff accounts are created by this seed — run `yarn staff:create` to ' +
        'provision the first Platform Admin.',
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
