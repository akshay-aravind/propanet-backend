import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { AuthzService } from '../authz/authz.service';
import { AuditService } from '../common/audit/audit.service';
import { AddMemberDto } from './dto/add-member.dto';
import { AssignRoleDto } from './dto/assign-role.dto';

/**
 * Team management inside ONE business. "A business admin manages users within only
 * their own business" is enforced structurally: every read/write goes through
 * withTenant(), so RLS confines it to the caller's business — the controller never
 * sees or trusts a business id.
 */
@Injectable()
export class MembershipsService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
  ) {}

  /** Add an existing user to this business, optionally granting a role. */
  async addMember(dto: AddMemberDto) {
    const businessId = this.context.getRequired().businessId;
    const email = dto.email.trim().toLowerCase();

    return this.tenantDb.withTenant(async (tx) => {
      // Identity is global; the invitee must already have an account.
      const user = await tx.user.findUnique({
        where: { email },
        select: { id: true },
      });
      if (!user) {
        throw new NotFoundException('No Propanet user with that email');
      }

      const existing = await tx.membership.findFirst({
        where: { userId: user.id, businessId },
        select: { id: true },
      });
      if (existing) {
        throw new ConflictException(
          'User is already a member of this business',
        );
      }

      const membership = await tx.membership.create({
        data: { userId: user.id, businessId, status: 'ACTIVE' },
        select: { id: true, status: true },
      });

      if (dto.roleName) {
        await this.grantRole(tx, membership.id, businessId, dto.roleName);
      }

      await this.audit.logTenantAction(tx, {
        action: 'membership.add',
        resource: 'membership',
        resourceId: membership.id,
        after: { email, roleName: dto.roleName ?? null },
      });

      return { id: membership.id, email, status: membership.status };
    });
  }

  /** List the members of the caller's business. */
  async listMembers() {
    const businessId = this.context.getRequired().businessId;
    return this.tenantDb.withTenant((tx) =>
      tx.membership.findMany({
        // Explicit tenant filter + RLS backstop.
        where: { businessId },
        select: {
          id: true,
          status: true,
          createdAt: true,
          user: { select: { email: true } },
          roles: { select: { role: { select: { name: true } } } },
        },
        orderBy: { createdAt: 'asc' },
      }),
    );
  }

  /**
   * Grant a role to a member and bump their permsVersion so any outstanding
   * tenant token is invalidated on its next request (instant effect).
   */
  async assignRole(membershipId: string, dto: AssignRoleDto) {
    const businessId = this.context.getRequired().businessId;

    const result = await this.tenantDb.withTenant(async (tx) => {
      const membership = await tx.membership.findFirst({
        where: { id: membershipId, businessId },
        select: { id: true },
      });
      if (!membership) throw new NotFoundException('Membership not found');

      await this.grantRole(tx, membershipId, businessId, dto.roleName);

      await tx.membership.update({
        where: { id: membershipId },
        data: { permsVersion: { increment: 1 } },
      });

      await this.audit.logTenantAction(tx, {
        action: 'membership.assign_role',
        resource: 'membership',
        resourceId: membershipId,
        after: { roleName: dto.roleName },
      });

      return { membershipId, roleName: dto.roleName };
    });

    // Drop any cached grant so the new role takes effect immediately for in-flight
    // requests that already passed the middleware.
    this.authz.invalidate(membershipId);
    return result;
  }

  /** Resolve a role by name (tenant-authored first, else system template) and link it. */
  private async grantRole(
    tx: Prisma.TransactionClient,
    membershipId: string,
    businessId: string,
    roleName: string,
  ): Promise<void> {
    const role = await tx.role.findFirst({
      where: {
        name: roleName,
        OR: [{ businessId }, { businessId: null }],
      },
      // Prefer a business-authored role over a system template of the same name.
      orderBy: { businessId: { sort: 'desc', nulls: 'last' } },
      select: { id: true },
    });
    if (!role) throw new NotFoundException(`No role named "${roleName}"`);

    try {
      await tx.membershipRole.create({
        data: { membershipId, roleId: role.id, businessId },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('Member already has that role');
      }
      throw error;
    }
  }
}
