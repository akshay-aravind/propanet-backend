import { Module } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { CatalogService } from './catalog.service';

// Exported: the procurement (list/basket) and orders modules resolve catalogue
// items through this service so the anonymity field-whitelist has exactly one
// definition rather than being re-derived per caller.
@Module({
  controllers: [CatalogController],
  providers: [CatalogService],
  exports: [CatalogService],
})
export class CatalogModule {}
