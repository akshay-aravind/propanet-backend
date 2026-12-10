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
import { OrdersService } from './orders.service';
import { OrderReviewsService } from './order-reviews.service';
import { ReviewOrderDto } from './dto/order-review.dto';
import { CheckoutDto } from './dto/checkout.dto';
import { ListOrdersQueryDto } from './dto/list-orders.dto';
import { TransitionOrderDto } from './dto/transition-order.dto';
import { CreateBuyerNoteDto } from './dto/order-notes.dto';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';

/**
 * The buyer's orders with Propanet. A supplier's side of the same sale is a
 * purchase order (/api/v1/purchase-orders): the two never share a document.
 *
 * Permissions split along what the action means: `order.create` places one,
 * `order.read` views, `order.cancel` stops it.
 */
@Controller('api/v1/orders')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly reviews: OrderReviewsService,
  ) {}

  /** Turn the basket into an order, priced by quantity across Propanet's sources. */
  @Post('checkout')
  @RequirePermission('order.create')
  checkout(@Body() dto: CheckoutDto) {
    return this.orders.checkout(dto);
  }

  @Get()
  @RequirePermission('order.read')
  list(@Query() query: ListOrdersQueryDto) {
    return this.orders.list(query);
  }

  @Get(':id')
  @RequirePermission('order.read')
  findOne(@Param('id') id: string) {
    return this.orders.findOne(id);
  }

  /**
   * Move the order along its lifecycle — for a buyer, that means cancelling it. The
   * route only requires being able to see orders; the service asserts the permission
   * for THIS move and checks the lifecycle for whether the buyer may make it now.
   */
  @Patch(':id/status')
  @RequirePermission('order.read')
  transition(@Param('id') id: string, @Body() dto: TransitionOrderDto) {
    return this.orders.transition(id, dto);
  }

  // ── Buyer-private notes ────────────────────────────────────────────────────

  @Get(':id/notes')
  @RequirePermission('order.read')
  listNotes(@Param('id') id: string) {
    return this.orders.listBuyerNotes(id);
  }

  @Post(':id/notes')
  @RequirePermission('order.create')
  addNote(@Param('id') id: string, @Body() dto: CreateBuyerNoteDto) {
    return this.orders.addBuyerNote(id, dto.note, dto.costCenter);
  }

  // ── The buyer's review of a delivered order ────────────────────────────────

  @Get(':id/review')
  @RequirePermission('order.read')
  getReview(@Param('id') id: string) {
    return this.reviews.get(id);
  }

  /** Whoever may place orders may say how one went. */
  @Put(':id/review')
  @RequirePermission('order.create')
  review(@Param('id') id: string, @Body() dto: ReviewOrderDto) {
    return this.reviews.upsert(id, dto);
  }
}
