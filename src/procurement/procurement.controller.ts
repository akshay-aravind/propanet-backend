import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ProcurementService } from './procurement.service';
import { AddToListDto, SetCartItemDto } from './dto/procurement.dto';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';

/**
 * The buyer's saved list and basket. Both are scoped to the caller's business by the
 * tenant middleware — no business id appears in any of these URLs.
 *
 * Every basket mutation returns the whole basket. The client then renders server
 * state rather than reconciling an optimistic guess, which is what keeps two tabs
 * (or two staff on the same account) from disagreeing about what is in it.
 */
@Controller('api/v1/procurement')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class ProcurementController {
  constructor(private readonly procurement: ProcurementService) {}

  // ── My List ────────────────────────────────────────────────────────────────

  @Get('list')
  @RequirePermission('procurement.manage_list')
  getList() {
    return this.procurement.getList();
  }

  @Post('list')
  @RequirePermission('procurement.manage_list')
  addToList(@Body() dto: AddToListDto) {
    return this.procurement.addToList(dto.productId);
  }

  @Delete('list/:productId')
  @RequirePermission('procurement.manage_list')
  removeFromList(@Param('productId') productId: string) {
    return this.procurement.removeFromList(productId);
  }

  // ── Basket ─────────────────────────────────────────────────────────────────

  @Get('cart')
  @RequirePermission('procurement.manage_cart')
  getCart() {
    return this.procurement.getCart();
  }

  // PUT, not POST: setting a line to a quantity is idempotent, so a retried request
  // cannot double the amount in the basket.
  @Put('cart/items/:productId')
  @RequirePermission('procurement.manage_cart')
  setCartItem(
    @Param('productId') productId: string,
    @Body() dto: SetCartItemDto,
  ) {
    return this.procurement.setCartItem(productId, dto.quantity);
  }

  @Delete('cart')
  @RequirePermission('procurement.manage_cart')
  clearCart() {
    return this.procurement.clearCart();
  }
}
