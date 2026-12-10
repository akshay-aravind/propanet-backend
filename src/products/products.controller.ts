import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ProductsService } from './products.service';
import { UpdateProductDto } from './dto/update-product.dto';
import { ListProductsQueryDto } from './dto/list-products.dto';
import { SetPublishedDto } from './dto/set-published.dto';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';

/**
 * A supplier's products: the ones Propanet has assigned it. There is no create or
 * delete here — a supplier asks for a new product through /api/v1/product-requests,
 * and archives one it no longer sells. Tenant-scoped: The business is derived from the JWT (via the
 * tenant middleware) and never appears in the URL — `/api/v1/products/:id`, not
 * `/businesses/:businessId/products/:id`, which would be an IDOR waiting to happen.
 */
@Controller('api/v1/products')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class ProductsController {
  constructor(private readonly productsService: ProductsService) {}

  @Get()
  @RequirePermission('product.read')
  list(@Query() query: ListProductsQueryDto) {
    return this.productsService.list(query);
  }

  @Get(':id')
  @RequirePermission('product.read')
  findOne(@Param('id') id: string) {
    return this.productsService.findOne(id);
  }

  @Patch(':id')
  @RequirePermission('product.update')
  update(@Param('id') id: string, @Body() dto: UpdateProductDto) {
    return this.productsService.update(id, dto);
  }

  /**
   * Listing/unlisting is gated by its own permission: a Warehouse role may correct
   * stock levels all day without being able to put a price in front of the market.
   */
  @Patch(':id/listing')
  @RequirePermission('product.publish')
  setPublished(@Param('id') id: string, @Body() dto: SetPublishedDto) {
    return this.productsService.setPublished(id, dto.published);
  }
}
