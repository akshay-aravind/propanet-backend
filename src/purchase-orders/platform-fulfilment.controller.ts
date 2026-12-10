import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PlatformAuthGuard } from '../auth/guards/platform-auth.guard';
import {
  PlatformPermissionGuard,
  RequirePlatformPermission,
} from '../platform/platform-authz';
import { TransitionOrderDto } from '../orders/dto/transition-order.dto';
import { PlatformFulfilmentService } from './platform-fulfilment.service';
import { OrderSourcingService } from './order-sourcing.service';
import {
  PlanSourcingDto,
  RouteOrderDto,
  SetLineSourcingDto,
} from './dto/routing.dto';
import {
  ListPlatformPurchaseOrdersQueryDto,
  TransitionPurchaseOrderDto,
} from './dto/purchase-order.dto';

/**
 * Propanet's fulfilment desk: which suppliers fill an order, and the purchase orders
 * that result. Orders route themselves at checkout; staff re-source and retry here.
 * Staff plane only.
 */
@Controller('platform/v1')
@UseGuards(PlatformAuthGuard, PlatformPermissionGuard)
export class PlatformFulfilmentController {
  constructor(
    private readonly fulfilment: PlatformFulfilmentService,
    private readonly sourcing: OrderSourcingService,
  ) {}

  @Get('orders/:id')
  @RequirePlatformPermission('platform.order.read')
  getOrder(@Param('id') id: string) {
    return this.fulfilment.getOrder(id);
  }

  /** Re-plan lines from the live offers, cheapest first. */
  @Post('orders/:id/sourcing/plan')
  @RequirePlatformPermission('platform.order.manage')
  plan(@Param('id') id: string, @Body() dto: PlanSourcingDto) {
    return this.sourcing.plan(id, dto);
  }

  /** Choose one line's suppliers and quantities by hand. */
  @Put('orders/:id/lines/:lineId/sourcing')
  @RequirePlatformPermission('platform.order.manage')
  setLine(
    @Param('id') id: string,
    @Param('lineId') lineId: string,
    @Body() dto: SetLineSourcingDto,
  ) {
    return this.sourcing.setLine(id, lineId, dto);
  }

  /**
   * Source any units still without a supplier and send every unsent share. Orders
   * route themselves at checkout; this is the retry once staff fix what blocked it.
   */
  @Post('orders/:id/route')
  @RequirePlatformPermission('platform.order.manage')
  route(@Param('id') id: string, @Body() dto: RouteOrderDto) {
    return this.sourcing.route(id, dto);
  }

  @Patch('orders/:id/status')
  @RequirePlatformPermission('platform.order.manage')
  transitionOrder(@Param('id') id: string, @Body() dto: TransitionOrderDto) {
    return this.fulfilment.transitionOrder(id, dto);
  }

  @Get('purchase-orders')
  @RequirePlatformPermission('platform.order.read')
  listPurchaseOrders(@Query() query: ListPlatformPurchaseOrdersQueryDto) {
    return this.fulfilment.listPurchaseOrders(query);
  }

  @Get('purchase-orders/:id')
  @RequirePlatformPermission('platform.order.read')
  getPurchaseOrder(@Param('id') id: string) {
    return this.fulfilment.getPurchaseOrder(id);
  }

  @Patch('purchase-orders/:id/status')
  @RequirePlatformPermission('platform.order.manage')
  transitionPurchaseOrder(
    @Param('id') id: string,
    @Body() dto: TransitionPurchaseOrderDto,
  ) {
    return this.fulfilment.transitionPurchaseOrder(id, dto);
  }
}
