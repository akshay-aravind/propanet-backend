import { Module } from '@nestjs/common';
import { CatalogAdminController } from './catalog-admin.controller';
import { CatalogAdminService } from './catalog-admin.service';
import { OfferAdminController } from './offer-admin.controller';
import { OfferAdminService } from './offer-admin.service';

/**
 * Propanet's sourcing and pricing: the staff catalogue, and (as plain functions in
 * sourcing.ts) the offer selection and availability every other module uses.
 */
@Module({
  controllers: [CatalogAdminController, OfferAdminController],
  providers: [CatalogAdminService, OfferAdminService],
  exports: [CatalogAdminService],
})
export class SourcingModule {}
