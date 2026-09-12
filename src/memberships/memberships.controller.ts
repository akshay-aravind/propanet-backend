import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { MembershipsService } from './memberships.service';
import { AddMemberDto } from './dto/add-member.dto';
import { AssignRoleDto } from './dto/assign-role.dto';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';

/**
 * Team management for the caller's own business. Tenant-scoped: the business comes
 * from the JWT (via the middleware), never from the URL. Every route is permission-
 * gated; the tenant context is enforced by TenantAuthGuard as a backstop.
 */
@Controller('api/v1/memberships')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class MembershipsController {
  constructor(private readonly membershipsService: MembershipsService) {}

  @Post()
  @RequirePermission('membership.add')
  addMember(@Body() dto: AddMemberDto) {
    return this.membershipsService.addMember(dto);
  }

  @Get()
  @RequirePermission('membership.read')
  listMembers() {
    return this.membershipsService.listMembers();
  }

  @Post(':id/roles')
  @RequirePermission('membership.manage_roles')
  assignRole(@Param('id') id: string, @Body() dto: AssignRoleDto) {
    return this.membershipsService.assignRole(id, dto);
  }
}
