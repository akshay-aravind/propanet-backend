import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PlatformAuthGuard } from '../auth/guards/platform-auth.guard';
import {
  PlatformPermissionGuard,
  RequirePlatformPermission,
} from '../platform/platform-authz';
import { InvoicesService } from './invoices.service';
import {
  IssueInvoiceDto,
  ListPlatformInvoicesQueryDto,
  RecordPaymentDto,
  VoidInvoiceDto,
} from './dto/invoice-actions.dto';

/** Propanet billing its buyers: invoices, payments received, voids. */
@Controller('platform/v1/invoices')
@UseGuards(PlatformAuthGuard, PlatformPermissionGuard)
export class PlatformInvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get()
  @RequirePlatformPermission('platform.invoice.manage')
  list(@Query() query: ListPlatformInvoicesQueryDto) {
    return this.invoices.listForPlatform(query);
  }

  @Get(':id')
  @RequirePlatformPermission('platform.invoice.manage')
  findOne(@Param('id') id: string) {
    return this.invoices.getForPlatform(id);
  }

  @Post()
  @RequirePlatformPermission('platform.invoice.manage')
  issue(@Body() dto: IssueInvoiceDto) {
    return this.invoices.issueForOrder(dto.orderId, dto.dueDate);
  }

  /** Idempotent on the payment reference: a retry returns the original payment. */
  @Post(':id/payments')
  @RequirePlatformPermission('platform.invoice.manage')
  recordPayment(@Param('id') id: string, @Body() dto: RecordPaymentDto) {
    return this.invoices.recordPayment(id, dto);
  }

  @Post(':id/void')
  @HttpCode(HttpStatus.OK)
  @RequirePlatformPermission('platform.invoice.manage')
  void(@Param('id') id: string, @Body() dto: VoidInvoiceDto) {
    return this.invoices.void(id, dto.reason);
  }

  /** Run the overdue sweep now, rather than on the scheduler's next pass. */
  @Post('sweep-overdue')
  @HttpCode(HttpStatus.OK)
  @RequirePlatformPermission('platform.invoice.manage')
  sweepOverdue() {
    return this.invoices.markOverdue();
  }
}
