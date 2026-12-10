import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { ListInvoicesQueryDto } from './dto/list-invoices.dto';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';

/**
 * A tenant's billing — read only. Propanet raises invoices (it is the merchant of
 * record), so there is no tenant-facing write here at all; the RLS policy says the
 * same thing, independently of this controller.
 */
@Controller('api/v1/invoices')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get()
  @RequirePermission('invoice.read')
  list(@Query() query: ListInvoicesQueryDto) {
    return this.invoices.list(query);
  }

  @Get(':id')
  @RequirePermission('invoice.read')
  findOne(@Param('id') id: string) {
    return this.invoices.findOne(id);
  }
}
