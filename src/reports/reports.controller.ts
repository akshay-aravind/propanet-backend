import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ReportsService } from './reports.service';
import { OverviewQueryDto } from './dto/overview.dto';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';

/**
 * A tenant's own numbers. Scoped to the caller's business throughout — there is no
 * parameter here that could widen it to anyone else's.
 */
@Controller('api/v1/reports')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('overview')
  @RequirePermission('report.read')
  overview(@Query() query: OverviewQueryDto) {
    return this.reports.overview(query.role ?? 'buyer', query.windowDays);
  }
}
