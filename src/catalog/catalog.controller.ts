import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { CatalogService } from './catalog.service';
import { BrowseCatalogQueryDto } from './dto/browse-catalog.dto';
import { QuantityQueryDto } from '../sourcing/dto/quantity.dto';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { PermissionGuard } from '../authz/permission.guard';
import { RequirePermission } from '../authz/require-permission.decorator';

/**
 * The marketplace a buyer shops: every listed product from every active seller,
 * presented as one Propanet catalogue with no supplier attribution anywhere in the
 * response (see CatalogService's field whitelist).
 *
 * Authenticated, not public: browsing requires a tenant token because the RLS
 * marketplace policy keys off having a business context at all. That also means
 * competitors cannot scrape prices without an account.
 *
 * Guarded by `catalog.browse` rather than `product.read` — the latter means "see my
 * own catalogue" and a seller's Warehouse staff having it should not imply the
 * right to shop the whole market.
 */
@Controller('api/v1/catalog')
@UseGuards(TenantAuthGuard, PermissionGuard)
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get('categories')
  @RequirePermission('catalog.browse')
  categories() {
    return this.catalog.categories();
  }

  @Get()
  @RequirePermission('catalog.browse')
  browse(@Query() query: BrowseCatalogQueryDto) {
    return this.catalog.browse(query);
  }

  // Declared after 'categories' so that literal path is matched first rather than
  // being swallowed as an :id.
  @Get(':id')
  @RequirePermission('catalog.browse')
  findOne(@Param('id') id: string) {
    return this.catalog.findOne(id);
  }

  /** What a quantity costs: the average, the parts at each price, any shortfall. */
  @Get(':id/price')
  @RequirePermission('catalog.browse')
  priceFor(@Param('id') id: string, @Query() query: QuantityQueryDto) {
    return this.catalog.priceFor(id, query.quantity);
  }
}
