import { Module } from '@nestjs/common';
import { SourcingModule } from '../sourcing/sourcing.module';
import { ProductRequestsController } from './product-requests.controller';
import { PlatformProductRequestsController } from './platform-product-requests.controller';
import { ProductRequestsService } from './product-requests.service';
import { PlatformProductRequestsService } from './platform-product-requests.service';

/**
 * How a supplier comes to sell a product: it asks, Propanet decides (see
 * PlatformProductRequestsService). Approval reuses the staff catalogue's own create
 * and map steps, so a supplier added this way is priced exactly as one added by hand.
 */
@Module({
  imports: [SourcingModule],
  controllers: [ProductRequestsController, PlatformProductRequestsController],
  providers: [ProductRequestsService, PlatformProductRequestsService],
})
export class ProductRequestsModule {}
