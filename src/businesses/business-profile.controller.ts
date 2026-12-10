import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';
import { BusinessesService } from './businesses.service';
import { UpdateBusinessDto } from './dto/update-business.dto';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';

/**
 * The caller's own business profile.
 *
 * Singular path, and no id anywhere in it: the business is whichever one the token
 * names. There is no route by which a tenant can ask about a business that is not
 * its own — nor one by which it can create a business, which is Propanet's job
 * (POST /platform/v1/businesses).
 */
@Controller('api/v1/business')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class BusinessProfileController {
  constructor(private readonly businesses: BusinessesService) {}

  @Get()
  @RequirePermission('business.read')
  getOwn() {
    return this.businesses.getOwn();
  }

  @Patch()
  @RequirePermission('business.update')
  updateOwn(@Body() dto: UpdateBusinessDto) {
    return this.businesses.updateOwn(dto);
  }
}
