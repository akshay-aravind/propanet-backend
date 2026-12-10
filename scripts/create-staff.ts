/**
 * Provision a Propanet staff account.
 *
 * Staff are never self-service — there is no `POST /platform/v1/auth/register` and
 * there should not be. This script is how the FIRST employee account comes into
 * existence, out of band, run by someone with database credentials. After that,
 * a Platform Admin makes the rest in the console (POST /platform/v1/employees).
 *
 * There is no bootstrap endpoint that hands out an admin account while the employees
 * table is empty, and there should not be: that is a race with whoever finds the
 * deployment first.
 *
 *   yarn staff:create --email ops@propanet.ae --role "Platform Admin"
 *
 * The password is generated and printed ONCE. It is not stored anywhere but the
 * bcrypt hash, and not logged by the application — if it is lost, rerun with
 * --reset-password rather than trying to recover it.
 *
 * Runs as the migration owner (MIGRATE_DATABASE_URL), like the seed: `employees` is
 * platform-plane and carries no tenant scope.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as bcrypt from 'bcrypt';
import * as crypto from 'node:crypto';

const BCRYPT_ROUNDS = 10;
const DEFAULT_ROLE = 'Platform Admin';

interface Args {
  email: string;
  role: string;
  resetPassword: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };

  const email = get('--email');
  if (!email) {
    throw new Error(
      'Usage: yarn staff:create --email <address> [--role "Platform Admin"] [--reset-password]',
    );
  }

  return {
    email: email.trim().toLowerCase(),
    role: get('--role') ?? DEFAULT_ROLE,
    resetPassword: argv.includes('--reset-password'),
  };
}

/** A password long enough that the generator, not the operator, is the weak link. */
function generatePassword(): string {
  return crypto.randomBytes(18).toString('base64url');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const connectionString =
    process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL not set');

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });

  try {
    const role = await prisma.platformRole.findUnique({
      where: { name: args.role },
      select: { id: true, name: true },
    });
    if (!role) {
      throw new Error(
        `No platform role named "${args.role}". Run \`yarn db:seed\` first, or check the name.`,
      );
    }

    const existing = await prisma.employee.findUnique({
      where: { email: args.email },
      select: { id: true },
    });

    if (existing && !args.resetPassword) {
      // Attaching a role to an existing account is safe and useful; silently
      // resetting their password would not be.
      await prisma.employeeRole.upsert({
        where: {
          employeeId_roleId: { employeeId: existing.id, roleId: role.id },
        },
        create: { employeeId: existing.id, roleId: role.id },
        update: {},
      });

      console.log(
        `${args.email} already exists — granted role "${role.name}". ` +
          `Pass --reset-password to issue a new password.`,
      );
      return;
    }

    const password = generatePassword();
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    const employee = await prisma.employee.upsert({
      where: { email: args.email },
      create: { email: args.email, password: hash, status: 'ACTIVE' },
      update: { password: hash, status: 'ACTIVE' },
      select: { id: true, email: true },
    });

    await prisma.employeeRole.upsert({
      where: {
        employeeId_roleId: { employeeId: employee.id, roleId: role.id },
      },
      create: { employeeId: employee.id, roleId: role.id },
      update: {},
    });

    console.log(
      [
        '',
        `Staff account ready: ${employee.email}`,
        `Role:     ${role.name}`,
        `Password: ${password}`,
        '',
        'This password is shown once and is not recoverable. Store it in a password',
        'manager now, and have the account holder change it at first sign-in.',
        '',
      ].join('\n'),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(
    'staff:create failed:',
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
});
