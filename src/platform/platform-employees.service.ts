import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EmployeeStatus, Prisma } from '@prisma/client';
import { generatePassword, hashSecret } from '../auth/passwords';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { CreateEmployeeDto, UpdateEmployeeDto } from './dto/employee.dto';

const EMPLOYEE_FIELDS = {
  id: true,
  email: true,
  status: true,
  createdAt: true,
  roles: { select: { role: { select: { id: true, name: true } } } },
} satisfies Prisma.EmployeeSelect;

/**
 * Propanet's own staff accounts, managed from inside the admin console.
 *
 * These are the accounts that can read across every tenant, so this is the most
 * consequential thing in the platform API and it is gated accordingly: only
 * `platform.employee.manage` reaches it, and only Platform Admin holds that.
 *
 * The FIRST account is still made out of band by `yarn staff:create`, and that is on
 * purpose — a bootstrap endpoint that provisions an admin when the table is empty is
 * a race with whoever finds the deployment first. Once one admin exists, they make
 * the rest here.
 *
 * `employees` is platform-plane and carries no RLS, but every write still runs inside
 * withPlatform(): the audit row that records it has a null business_id, and the
 * audit_log insert policy admits that only under a platform actor.
 */
@Injectable()
export class PlatformEmployeesService {
  private readonly logger = new Logger(PlatformEmployeesService.name);

  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
  ) {}

  /** Every staff account and the platform roles it holds. */
  async list() {
    return this.platformDb.withPlatform((tx) =>
      tx.employee.findMany({
        select: EMPLOYEE_FIELDS,
        orderBy: { createdAt: 'asc' },
      }),
    );
  }

  /** The platform roles a new account can be given — seeded, never free-text. */
  async listRoles() {
    return this.platformDb.withPlatform((tx) =>
      tx.platformRole.findMany({
        select: {
          id: true,
          name: true,
          permissions: { select: { permissionCode: true } },
        },
        orderBy: { name: 'asc' },
      }),
    );
  }

  async create(dto: CreateEmployeeDto) {
    const actor = this.context.getRequired();
    const email = dto.email.trim().toLowerCase();
    const chosen = Boolean(dto.password);
    const password = dto.password ?? generatePassword();

    return this.platformDb.withPlatform(async (tx) => {
      const existing = await tx.employee.findUnique({
        where: { email },
        select: { id: true },
      });
      // Staff accounts are not enumerable by outsiders — this endpoint is already
      // behind the most restricted permission there is, so a specific error here
      // helps the admin rather than helping an attacker.
      if (existing) {
        throw new ConflictException('A staff account with that email exists');
      }

      const role = await this.requireRole(tx, dto.roleName);

      const employee = await tx.employee.create({
        data: {
          email,
          password: await hashSecret(password),
          status: EmployeeStatus.ACTIVE,
          roles: { create: { roleId: role.id } },
        },
        select: EMPLOYEE_FIELDS,
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: actor.employeeId,
        // No tenant was touched: this is a platform-plane event.
        businessId: null,
        action: 'employee.create',
        resource: 'employee',
        resourceId: employee.id,
        after: {
          email,
          roleName: role.name,
          passwordSource: chosen ? 'chosen' : 'generated',
        },
      });

      this.logger.warn(
        `Staff account ${email} created by ${actor.email} with role ${role.name}`,
      );

      // Shown once, in the response, and never stored in plaintext.
      return { ...employee, temporaryPassword: password };
    });
  }

  /**
   * Suspend/reinstate a staff account, replace its roles, or reset its password.
   *
   * A staff member cannot suspend themselves, because an admin who locks themselves
   * out of the console needs a DBA to get back in.
   */
  async update(id: string, dto: UpdateEmployeeDto) {
    const actor = this.context.getRequired();

    // A supplied password is itself a reset instruction.
    const resetting = Boolean(dto.resetPassword || dto.newPassword);

    if (dto.status === undefined && dto.roleNames === undefined && !resetting) {
      throw new BadRequestException('Nothing to change');
    }

    if (id === actor.employeeId && dto.status === EmployeeStatus.SUSPENDED) {
      throw new BadRequestException('You cannot suspend your own account');
    }

    const password = resetting ? (dto.newPassword ?? generatePassword()) : null;

    return this.platformDb.withPlatform(async (tx) => {
      const before = await tx.employee.findUnique({
        where: { id },
        select: EMPLOYEE_FIELDS,
      });
      if (!before) throw new NotFoundException('Staff account not found');

      if (dto.roleNames !== undefined) {
        const wanted = [...new Set(dto.roleNames.map((name) => name.trim()))];
        if (wanted.length === 0) {
          throw new BadRequestException(
            'A staff account must hold at least one role',
          );
        }

        // Same lockout as self-suspension, other door: an admin who drops their own
        // Platform Admin role loses platform.employee.manage and cannot put it back.
        // It also stops anyone granting themselves a role nobody else approved.
        // Compared as sets, so re-sending the roles one already holds is fine.
        const current = new Set(before.roles.map((entry) => entry.role.name));
        const changed =
          wanted.length !== current.size ||
          wanted.some((name) => !current.has(name));
        if (id === actor.employeeId && changed) {
          throw new BadRequestException(
            'You cannot change your own roles. Ask another Platform Admin.',
          );
        }

        const roles = await Promise.all(
          wanted.map((name) => this.requireRole(tx, name)),
        );
        await tx.employeeRole.deleteMany({ where: { employeeId: id } });
        await tx.employeeRole.createMany({
          data: roles.map((role) => ({ employeeId: id, roleId: role.id })),
        });
      }

      const employee = await tx.employee.update({
        where: { id },
        data: {
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          ...(password ? { password: await hashSecret(password) } : {}),
        },
        select: EMPLOYEE_FIELDS,
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: actor.employeeId,
        businessId: null,
        action: 'employee.update',
        resource: 'employee',
        resourceId: id,
        before: {
          status: before.status,
          roles: before.roles.map((entry) => entry.role.name),
        },
        after: {
          status: employee.status,
          roles: employee.roles.map((entry) => entry.role.name),
          passwordReset: Boolean(password),
          ...(password
            ? { passwordSource: dto.newPassword ? 'chosen' : 'generated' }
            : {}),
        },
      });

      this.logger.warn(
        `Staff account ${employee.email} changed by ${actor.email}`,
      );

      return { ...employee, temporaryPassword: password };
    });
  }

  private async requireRole(tx: Prisma.TransactionClient, name: string) {
    const role = await tx.platformRole.findUnique({
      where: { name: name.trim() },
      select: { id: true, name: true },
    });
    if (!role) throw new NotFoundException(`No platform role named "${name}"`);
    return role;
  }
}
