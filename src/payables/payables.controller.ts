import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { PlatformAuthGuard } from '../auth/guards/platform-auth.guard';
import {
  PlatformPermissionGuard,
  RequirePlatformPermission,
} from '../platform/platform-authz';
import { RecordPaymentDto } from '../invoices/dto/invoice-actions.dto';
import { PayablesService } from './payables.service';
import {
  ListPayablesQueryDto,
  ListPlatformPayablesQueryDto,
  UpdatePayableDto,
  VoidPayableDto,
} from './dto/payable.dto';

/** What Propanet owes this supplier. Read-only: Propanet records the payments. */
@Controller('api/v1/payables')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class PayablesController {
  constructor(private readonly payables: PayablesService) {}

  @Get()
  @RequirePermission('invoice.read')
  list(@Query() query: ListPayablesQueryDto) {
    return this.payables.list(query);
  }

  @Get(':id')
  @RequirePermission('invoice.read')
  findOne(@Param('id') id: string) {
    return this.payables.findOne(id);
  }
}

/** Propanet's supplier payables: record supplier invoices and payments out. */
@Controller('platform/v1/payables')
@UseGuards(PlatformAuthGuard, PlatformPermissionGuard)
export class PlatformPayablesController {
  constructor(private readonly payables: PayablesService) {}

  @Get()
  @RequirePlatformPermission('platform.payable.manage')
  list(@Query() query: ListPlatformPayablesQueryDto) {
    return this.payables.listForPlatform(query);
  }

  @Get(':id')
  @RequirePlatformPermission('platform.payable.manage')
  findOne(@Param('id') id: string) {
    return this.payables.getForPlatform(id);
  }

  @Patch(':id')
  @RequirePlatformPermission('platform.payable.manage')
  update(@Param('id') id: string, @Body() dto: UpdatePayableDto) {
    return this.payables.update(id, dto);
  }

  /** Idempotent on the payment reference: a retry returns the original payment. */
  @Post(':id/payments')
  @RequirePlatformPermission('platform.payable.manage')
  recordPayment(@Param('id') id: string, @Body() dto: RecordPaymentDto) {
    return this.payables.recordPayment(id, dto);
  }

  @Post(':id/void')
  @HttpCode(HttpStatus.OK)
  @RequirePlatformPermission('platform.payable.manage')
  void(@Param('id') id: string, @Body() dto: VoidPayableDto) {
    return this.payables.void(id, dto.reason);
  }
}
