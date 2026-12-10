import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { ProductRequestsService } from './product-requests.service';
import {
  CreateProductRequestDto,
  ListProductRequestsQueryDto,
} from './dto/product-request.dto';

/**
 * A supplier's requests to supply products. Suppliers sell only what Propanet assigns
 * them; this is how they ask. `product.create` is the authority to ask — there is no
 * route that creates an offer directly.
 */
@Controller('api/v1/product-requests')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class ProductRequestsController {
  constructor(private readonly requests: ProductRequestsService) {}

  @Get()
  @RequirePermission('product.read')
  list(@Query() query: ListProductRequestsQueryDto) {
    return this.requests.list(query);
  }

  @Get(':id')
  @RequirePermission('product.read')
  findOne(@Param('id') id: string) {
    return this.requests.findOne(id);
  }

  @Post()
  @RequirePermission('product.create')
  create(@Body() dto: CreateProductRequestDto) {
    return this.requests.create(dto);
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @RequirePermission('product.create')
  withdraw(@Param('id') id: string) {
    return this.requests.withdraw(id);
  }
}
