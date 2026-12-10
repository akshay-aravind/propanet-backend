import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { AccessRequestStatus, MembershipStatus, Prisma } from '@prisma/client';
import { generatePassword, hashSecret } from '../auth/passwords';
import { isUniqueViolationOn } from '../common/prisma-errors';
import * as crypto from 'node:crypto';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { AuthzService } from '../authz/authz.service';
import { slugify } from '../common/slug';
import {
  ProvisionBusinessDto,
  ProvisionUserDto,
  UpdateProvisionedUserDto,
} from './dto/provision-business.dto';

// The system role a business's first user is bootstrapped with. Seeded as a template
// (businessId = null) — see prisma/seed.ts.
const OWNER_ROLE_NAME = 'Owner';

const BUSINESS_FIELDS = {
  id: true,
  name: true,
  slug: true,
  legalName: true,
  taxId: true,
  contactEmail: true,
  contactPhone: true,
  addressLine1: true,
  addressLine2: true,
  city: true,
  postalCode: true,
  country: true,
  canBuy: true,
  canSell: true,
  status: true,
  createdAt: true,
} satisfies Prisma.BusinessSelect;

const MEMBER_FIELDS = {
  id: true,
  status: true,
  createdAt: true,
  businessId: true,
  user: { select: { id: true, email: true, name: true, status: true } },
  roles: { select: { role: { select: { name: true } } } },
} satisfies Prisma.MembershipSelect;

/**
 * Account provisioning — how every customer, and every customer's user, comes to exist.
 *
 * Propanet is a closed marketplace. There is no self-serve signup: a company asks for
 * access through the public contact form, a staff member talks to them, and then
 * creates the business and its people here. A tenant can see its own team but cannot
 * add to it, which is why `membership.add` is not in the tenant permission catalogue.
 *
 * Two rules this file exists to keep:
 *
 *   1. A password is returned in the response EXACTLY ONCE so it can be handed over,
 *      and persisted only as a bcrypt hash. Nothing reads one back — losing it means
 *      issuing a new one. Staff may supply one explicitly (there is no mail service
 *      to send a link through), but generation stays the default, and a chosen
 *      password is never applied to an account that already exists: identity is
 *      global, and one tenant's onboarding must not change a credential another
 *      tenant's user signs in with.
 *   2. Every write is attributed. It runs under withProvisioning(), which sets the
 *      platform actor alongside the tenant scope, and each mutation lands in the
 *      customer's OWN audit feed as actor_type=employee. A business can always see
 *      that Propanet added someone to it.
 */
@Injectable()
export class PlatformProvisioningService {
  private readonly logger = new Logger(PlatformProvisioningService.name);

  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
    private readonly authz: AuthzService,
  ) {}

  // ── Businesses ─────────────────────────────────────────────────────────────

  /**
   * Onboard a business and its first user in one transaction.
   *
   * The business id is generated up front so the GUC can be set before the INSERT —
   * the businesses RLS policy compares the row's own id, so a business cannot be
   * inserted without already being the active scope. Business, user, membership and
   * Owner role all commit together: a half-created customer (a business nobody can
   * sign into, or a user belonging to nothing) is not a state anyone should have to
   * clean up by hand.
   */
  async provisionBusiness(dto: ProvisionBusinessDto) {
    const { employeeId } = this.context.getRequired();
    const businessId = crypto.randomUUID();
    const slug = dto.slug ?? slugify(dto.name);
    const email = dto.owner.email.trim().toLowerCase();
    const chosen = Boolean(dto.owner.password);
    const password = dto.owner.password ?? generatePassword();
    const passwordHash = await hashSecret(password);

    try {
      const result = await this.platformDb.withProvisioning(
        businessId,
        async (tx) => {
          const business = await tx.business.create({
            data: {
              id: businessId,
              name: dto.name.trim(),
              slug,
              canBuy: dto.canBuy ?? true,
              canSell: dto.canSell ?? false,
              status: 'ACTIVE',
              legalName: dto.legalName,
              taxId: dto.taxId,
              contactEmail: dto.contactEmail ?? email,
              contactPhone: dto.contactPhone,
              addressLine1: dto.addressLine1,
              addressLine2: dto.addressLine2,
              city: dto.city,
              postalCode: dto.postalCode,
              country: dto.country,
            },
            select: BUSINESS_FIELDS,
          });

          // Identity is global: this person may already have a login from another
          // business they belong to. Reuse it rather than failing — and in that case
          // do NOT touch their password.
          const existing = await tx.user.findUnique({
            where: { email },
            select: { id: true, email: true, name: true },
          });

          const user =
            existing ??
            (await tx.user.create({
              data: { email, name: dto.owner.name, password: passwordHash },
              select: { id: true, email: true, name: true },
            }));

          const membership = await this.createMembership(
            tx,
            user.id,
            businessId,
            OWNER_ROLE_NAME,
          );

          await this.audit.record(tx, {
            actorType: 'employee',
            actorId: employeeId,
            businessId,
            onBehalfOf: businessId,
            action: 'business.provision',
            resource: 'business',
            resourceId: businessId,
            after: {
              name: business.name,
              slug: business.slug,
              canBuy: business.canBuy,
              canSell: business.canSell,
              ownerEmail: email,
              ownerExisted: existing !== null,
              // The fact, never the value.
              passwordSource: existing
                ? 'unchanged'
                : chosen
                  ? 'chosen'
                  : 'generated',
            },
          });

          if (dto.accessRequestId) {
            await this.closeAccessRequest(tx, dto.accessRequestId, businessId);
          }

          return {
            business,
            owner: {
              membershipId: membership.id,
              email: user.email,
              name: user.name,
              // Only meaningful for a brand-new login. An existing user keeps the
              // password they already have, and saying so is what stops a staff
              // member reading out a credential that will not work.
              temporaryPassword: existing ? null : password,
            },
          };
        },
      );

      this.logger.log(
        `Business ${result.business.slug} provisioned by ${employeeId}`,
      );
      return result;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        // The slug is the only unique value this request chooses; the owner's email
        // is reused rather than inserted when it already exists. A collision on it
        // means two onboardings raced for the same new person — retrying resolves it.
        throw new ConflictException(
          isUniqueViolationOn(error, 'slug')
            ? 'A business with that slug already exists'
            : 'That record was created by another request at the same time. Try again.',
        );
      }
      throw error;
    }
  }

  // ── A business's users ─────────────────────────────────────────────────────

  /** The people who can act for one business, with the roles they hold there. */
  async listUsers(businessId: string) {
    return this.platformDb.withPlatform(async (tx) => {
      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true },
      });
      if (!business) throw new NotFoundException('Business not found');

      return tx.membership.findMany({
        where: { businessId },
        select: MEMBER_FIELDS,
        orderBy: { createdAt: 'asc' },
      });
    });
  }

  /**
   * The roles that can be granted inside one business: the system templates every
   * business starts with, plus any role that business has authored for itself.
   *
   * Served rather than hardcoded in the admin console so that per-business roles —
   * which the schema already supports, and which nothing creates yet — appear in the
   * role picker the day something does, without a frontend release.
   *
   * A business-authored role shadows a template of the same name, matching how
   * grantRole() resolves one.
   */
  async listAssignableRoles(businessId: string) {
    await this.assertBusinessExists(businessId);

    return this.platformDb.withPlatform(async (tx) => {
      const roles = await tx.role.findMany({
        where: { OR: [{ businessId }, { businessId: null }] },
        select: {
          id: true,
          name: true,
          businessId: true,
          _count: { select: { permissions: true } },
        },
        orderBy: [
          { businessId: { sort: 'desc', nulls: 'last' } },
          { name: 'asc' },
        ],
      });

      const seen = new Set<string>();
      return roles
        .filter((role) => !seen.has(role.name) && seen.add(role.name))
        .map((role) => ({
          id: role.id,
          name: role.name,
          /** False for a seeded template shared by every business. */
          custom: role.businessId !== null,
          permissionCount: role._count.permissions,
        }));
    });
  }

  /**
   * Add a person to a business. Creates the login if this is their first Propanet
   * account; otherwise attaches the account they already have.
   */
  async addUser(businessId: string, dto: ProvisionUserDto) {
    const { employeeId } = this.context.getRequired();
    const email = dto.email.trim().toLowerCase();
    const chosen = Boolean(dto.password);
    const password = dto.password ?? generatePassword();
    const passwordHash = await hashSecret(password);

    await this.assertBusinessExists(businessId);

    return this.platformDb.withProvisioning(businessId, async (tx) => {
      const existing = await tx.user.findUnique({
        where: { email },
        select: { id: true, email: true, name: true },
      });

      const user =
        existing ??
        (await tx.user.create({
          data: { email, name: dto.name, password: passwordHash },
          select: { id: true, email: true, name: true },
        }));

      const alreadyMember = await tx.membership.findFirst({
        where: { userId: user.id, businessId },
        select: { id: true },
      });
      if (alreadyMember) {
        throw new ConflictException(
          'That person is already a member of this business',
        );
      }

      const membership = await this.createMembership(
        tx,
        user.id,
        businessId,
        dto.roleName,
      );

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId,
        onBehalfOf: businessId,
        action: 'membership.provision',
        resource: 'membership',
        resourceId: membership.id,
        after: {
          email,
          roleName: dto.roleName,
          userExisted: existing !== null,
          passwordSource: existing
            ? 'unchanged'
            : chosen
              ? 'chosen'
              : 'generated',
        },
      });

      return {
        membershipId: membership.id,
        email: user.email,
        name: user.name,
        status: membership.status,
        roleName: dto.roleName,
        temporaryPassword: existing ? null : password,
      };
    });
  }

  /**
   * Change a person's access to one business: their name, whether the membership is
   * active, which roles it carries, and — separately — a password reset.
   *
   * Roles are REPLACED rather than added to, so this endpoint can take a role away.
   * Any change to them bumps permsVersion, which invalidates that person's
   * outstanding tenant token on its very next request.
   */
  async updateUser(membershipId: string, dto: UpdateProvisionedUserDto) {
    const { employeeId } = this.context.getRequired();

    // A supplied password is itself a reset instruction; callers should not have to
    // send both flags to mean one thing.
    const resetting = Boolean(dto.resetPassword || dto.newPassword);

    if (
      dto.name === undefined &&
      dto.status === undefined &&
      dto.roleNames === undefined &&
      !resetting
    ) {
      throw new BadRequestException('Nothing to change');
    }

    // Which tenant this membership belongs to is a cross-tenant read, so it happens
    // on the platform plane before the scoped transaction opens.
    const businessId = await this.platformDb.withPlatform(async (tx) => {
      const membership = await tx.membership.findUnique({
        where: { id: membershipId },
        select: { businessId: true },
      });
      if (!membership) throw new NotFoundException('Member not found');
      return membership.businessId;
    });

    const password = resetting ? (dto.newPassword ?? generatePassword()) : null;
    const passwordHash = password ? await hashSecret(password) : null;

    const result = await this.platformDb.withProvisioning(
      businessId,
      async (tx) => {
        const before = await tx.membership.findFirst({
          where: { id: membershipId, businessId },
          select: MEMBER_FIELDS,
        });
        if (!before) throw new NotFoundException('Member not found');

        if (dto.roleNames !== undefined) {
          await this.replaceRoles(tx, membershipId, businessId, dto.roleNames);
        }

        await tx.membership.update({
          where: { id: membershipId },
          data: {
            ...(dto.status !== undefined ? { status: dto.status } : {}),
            // Any change to roles or standing must invalidate cached grants and
            // outstanding tokens — a suspended member holding a live token is not
            // suspended.
            ...(dto.roleNames !== undefined || dto.status !== undefined
              ? { permsVersion: { increment: 1 } }
              : {}),
          },
        });

        if (dto.name !== undefined || passwordHash) {
          await tx.user.update({
            where: { id: before.user.id },
            data: {
              ...(dto.name !== undefined ? { name: dto.name } : {}),
              ...(passwordHash ? { password: passwordHash } : {}),
            },
          });
        }

        // A reset is how staff respond to a compromised account, so it must end every
        // session the old password opened. Without this a stolen refresh token keeps
        // minting tokens for its full lifetime, and the reset changes nothing for the
        // person who already got in.
        if (passwordHash) {
          await tx.session.updateMany({
            where: { userId: before.user.id, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }

        const after = await tx.membership.findFirstOrThrow({
          where: { id: membershipId },
          select: MEMBER_FIELDS,
        });

        await this.audit.record(tx, {
          actorType: 'employee',
          actorId: employeeId,
          businessId,
          onBehalfOf: businessId,
          action: 'membership.update',
          resource: 'membership',
          resourceId: membershipId,
          before: {
            status: before.status,
            roles: before.roles.map((entry) => entry.role.name),
          },
          after: {
            status: after.status,
            roles: after.roles.map((entry) => entry.role.name),
            // Recorded as a fact, never with the value.
            passwordReset: Boolean(passwordHash),
            ...(passwordHash
              ? { passwordSource: dto.newPassword ? 'chosen' : 'generated' }
              : {}),
          },
        });

        return after;
      },
    );

    // Drop any cached grant so a revoked role stops working for requests that are
    // already past the middleware.
    this.authz.invalidate(membershipId);

    return { ...result, temporaryPassword: password };
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private async assertBusinessExists(businessId: string): Promise<void> {
    const business = await this.platformDb.withPlatform((tx) =>
      tx.business.findUnique({
        where: { id: businessId },
        select: { id: true },
      }),
    );
    if (!business) throw new NotFoundException('Business not found');
  }

  /** Create the membership and grant it one role, inside the caller's transaction. */
  private async createMembership(
    tx: Prisma.TransactionClient,
    userId: string,
    businessId: string,
    roleName: string,
  ) {
    const membership = await tx.membership.create({
      // ACTIVE, not INVITED: the account is handed over with a password, so there is
      // no invitation left to accept.
      data: { userId, businessId, status: MembershipStatus.ACTIVE },
      select: { id: true, status: true },
    });

    await this.grantRole(tx, membership.id, businessId, roleName);
    return membership;
  }

  /** Resolve a role by name (tenant-authored first, else system template) and link it. */
  private async grantRole(
    tx: Prisma.TransactionClient,
    membershipId: string,
    businessId: string,
    roleName: string,
  ): Promise<void> {
    const role = await tx.role.findFirst({
      where: { name: roleName, OR: [{ businessId }, { businessId: null }] },
      // Prefer a business-authored role over a system template of the same name.
      orderBy: { businessId: { sort: 'desc', nulls: 'last' } },
      select: { id: true },
    });
    if (!role) {
      if (roleName === OWNER_ROLE_NAME) {
        // The template seed hasn't run — a deployment error, not a caller error.
        throw new InternalServerErrorException(
          'Owner role template missing — run the permission/role seed.',
        );
      }
      throw new NotFoundException(`No role named "${roleName}"`);
    }

    await tx.membershipRole.create({
      data: { membershipId, roleId: role.id, businessId },
    });
  }

  /** Set a membership's roles to exactly this list. */
  private async replaceRoles(
    tx: Prisma.TransactionClient,
    membershipId: string,
    businessId: string,
    roleNames: string[],
  ): Promise<void> {
    const wanted = [...new Set(roleNames.map((name) => name.trim()))].filter(
      (name) => name.length > 0,
    );
    if (wanted.length === 0) {
      throw new BadRequestException('A member must hold at least one role');
    }

    await tx.membershipRole.deleteMany({ where: { membershipId, businessId } });
    for (const roleName of wanted) {
      await this.grantRole(tx, membershipId, businessId, roleName);
    }
  }

  /**
   * Mark the access request this business came from as approved, and record which
   * business it produced — that link is what makes the onboarding funnel followable
   * from "someone asked" to "someone is trading".
   */
  private async closeAccessRequest(
    tx: Prisma.TransactionClient,
    accessRequestId: string,
    businessId: string,
  ): Promise<void> {
    const { employeeId } = this.context.getRequired();
    await tx.accessRequest.updateMany({
      where: {
        id: accessRequestId,
        status: { not: AccessRequestStatus.APPROVED },
      },
      data: {
        status: AccessRequestStatus.APPROVED,
        handledBy: employeeId,
        handledAt: new Date(),
        onboardedBusinessId: businessId,
      },
    });
  }
}
