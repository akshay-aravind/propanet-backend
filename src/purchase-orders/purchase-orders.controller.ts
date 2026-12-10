import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { PurchaseOrdersService } from './purchase-orders.service';
import {
  ListPurchaseOrdersQueryDto,
  TransitionPurchaseOrderDto,
  UpdatePurchaseOrderFulfilmentDto,
} from './dto/purchase-order.dto';

/**
 * Propanet's purchase orders, as the supplier receiving them sees them. The supplier's
 * side of every sale: what to supply, at what cost, delivered where — with nothing of
 * the buyer beyond the delivery address and nothing of Propanet's selling price.
 */
@Controller('api/v1/purchase-orders')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class PurchaseOrdersController {
  constructor(private readonly purchaseOrders: PurchaseOrdersService) {}

  @Get()
  @RequirePermission('order.read')
  list(@Query() query: ListPurchaseOrdersQueryDto) {
    return this.purchaseOrders.list(query);
  }

  @Get(':id')
  @RequirePermission('order.read')
  findOne(@Param('id') id: string) {
    return this.purchaseOrders.findOne(id);
  }

  /**
   * Confirm, pack, dispatch, deliver — or decline. The route needs only read access;
   * the service asserts order.fulfil and checks the lifecycle for this move.
   */
  @Patch(':id/status')
  @RequirePermission('order.read')
  transition(@Param('id') id: string, @Body() dto: TransitionPurchaseOrderDto) {
    return this.purchaseOrders.transition(id, dto);
  }

  @Put(':id/fulfilment')
  @RequirePermission('order.fulfil')
  updateFulfilment(
    @Param('id') id: string,
    @Body() dto: UpdatePurchaseOrderFulfilmentDto,
  ) {
    return this.purchaseOrders.updateFulfilment(id, dto);
  }
}
