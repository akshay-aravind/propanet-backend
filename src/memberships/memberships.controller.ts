import { Controller, Get, UseGuards } from '@nestjs/common';
import { MembershipsService } from './memberships.service';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import {
  AnyMember,
  RequirePermission,
} from '../authz/require-permission.decorator';

/**
 * The caller's own team — read-only.
 *
 * Propanet provisions every user and every role (POST /platform/v1/businesses/:id/users),
 * so a business can see who acts for it and what they may do, but adding a colleague or
 * changing a role is a staff action on the platform plane. That is why there is no POST
 * here and no `membership.add` in the tenant permission catalogue: the authority does
 * not exist on this plane rather than merely being ungranted.
 *
 * Tenant-scoped: the business comes from the JWT (via the middleware), never from the
 * URL. TenantAuthGuard enforces that as a backstop.
 */
@Controller('api/v1/memberships')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class MembershipsController {
  constructor(private readonly membershipsService: MembershipsService) {}

  @Get()
  @RequirePermission('membership.read')
  listMembers() {
    return this.membershipsService.listMembers();
  }

  /**
   * The caller's own roles and permissions. No permission is required: knowing what
   * you yourself may do is not an authority, and every member needs it to be shown
   * the right screens. Marked explicitly: PermissionGuard refuses a route that
   * declares nothing.
   */
  @Get('me')
  @AnyMember()
  me() {
    return this.membershipsService.me();
  }
}
