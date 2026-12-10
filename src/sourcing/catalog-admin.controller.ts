import {
  Body,
  Controller,
  Delete,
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
import { CatalogAdminService } from './catalog-admin.service';
import {
  CreateCatalogProductDto,
  ListCatalogAdminQueryDto,
  MapOfferDto,
  PreferredOfferDto,
  PriceCatalogProductDto,
  UpdateCatalogProductDto,
} from './dto/catalog-admin.dto';
import { QuantityQueryDto } from './dto/quantity.dto';

/**
 * Propanet's catalogue, for staff: its products, the supplier offers behind each,
 * and the selling price buyers pay.
 */
@Controller('platform/v1/catalog')
@UseGuards(PlatformAuthGuard, PlatformPermissionGuard)
export class CatalogAdminController {
  constructor(private readonly catalog: CatalogAdminService) {}

  @Get()
  @RequirePlatformPermission('platform.product.read')
  list(@Query() query: ListCatalogAdminQueryDto) {
    return this.catalog.list(query);
  }

  // Declared before ':id' so the literal path is not swallowed as an id.
  @Get('categories')
  @RequirePlatformPermission('platform.product.read')
  categories() {
    return this.catalog.categories();
  }

  @Get(':id')
  @RequirePlatformPermission('platform.product.read')
  detail(@Param('id') id: string) {
    return this.catalog.detail(id);
  }

  /** How a quantity would be split across the offers today, at what cost and price. */
  @Get(':id/allocation')
  @RequirePlatformPermission('platform.product.read')
  allocation(@Param('id') id: string, @Query() query: QuantityQueryDto) {
    return this.catalog.allocationPreview(id, query.quantity);
  }

  @Post()
  @RequirePlatformPermission('platform.catalog.manage')
  create(@Body() dto: CreateCatalogProductDto) {
    return this.catalog.create(dto);
  }

  @Patch(':id')
  @RequirePlatformPermission('platform.catalog.manage')
  update(@Param('id') id: string, @Body() dto: UpdateCatalogProductDto) {
    return this.catalog.update(id, dto);
  }

  @Put(':id/pricing')
  @RequirePlatformPermission('platform.catalog.manage')
  price(@Param('id') id: string, @Body() dto: PriceCatalogProductDto) {
    return this.catalog.price(id, dto);
  }

  @Post(':id/offers')
  @RequirePlatformPermission('platform.catalog.manage')
  mapOffer(@Param('id') id: string, @Body() dto: MapOfferDto) {
    return this.catalog.mapOffer(id, dto.offerId);
  }

  @Delete(':id/offers/:offerId')
  @RequirePlatformPermission('platform.catalog.manage')
  unmapOffer(@Param('id') id: string, @Param('offerId') offerId: string) {
    return this.catalog.unmapOffer(id, offerId);
  }

  @Put(':id/preferred-offer')
  @RequirePlatformPermission('platform.catalog.manage')
  setPreferred(@Param('id') id: string, @Body() dto: PreferredOfferDto) {
    return this.catalog.setPreferred(id, dto.offerId ?? null);
  }
}
