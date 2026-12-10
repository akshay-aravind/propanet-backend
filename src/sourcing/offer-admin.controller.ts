import {
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { PlatformAuthGuard } from '../auth/guards/platform-auth.guard';
import {
  PlatformPermissionGuard,
  RequirePlatformPermission,
} from '../platform/platform-authz';
import { OfferAdminService } from './offer-admin.service';
import { AssignOfferDto, BlockOfferDto } from './dto/offer-admin.dto';

/**
 * Propanet's actions on suppliers' offers. Listing them is
 * `GET /platform/v1/products` (PlatformController); removing one from a catalogue
 * product is `DELETE /platform/v1/catalog/:id/offers/:offerId`.
 */
@Controller('platform/v1/offers')
@UseGuards(PlatformAuthGuard, PlatformPermissionGuard)
export class OfferAdminController {
  constructor(private readonly offers: OfferAdminService) {}

  /** Give a seller a catalogue product to sell, on terms agreed with it. */
  @Post()
  @RequirePlatformPermission('platform.catalog.manage')
  assign(@Body() dto: AssignOfferDto) {
    return this.offers.assign(dto);
  }

  @Post(':id/block')
  @HttpCode(200)
  @RequirePlatformPermission('platform.catalog.manage')
  block(@Param('id') id: string, @Body() dto: BlockOfferDto) {
    return this.offers.block(id, dto);
  }

  @Post(':id/unblock')
  @HttpCode(200)
  @RequirePlatformPermission('platform.catalog.manage')
  unblock(@Param('id') id: string) {
    return this.offers.unblock(id);
  }
}
