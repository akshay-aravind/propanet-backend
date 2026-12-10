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
import { PlatformAuthGuard } from '../auth/guards/platform-auth.guard';
import {
  PlatformPermissionGuard,
  RequirePlatformPermission,
} from '../platform/platform-authz';
import { PlatformProductRequestsService } from './platform-product-requests.service';
import {
  ApproveProductRequestDto,
  ListProductRequestsQueryDto,
  RejectProductRequestDto,
} from './dto/product-request.dto';

/** Propanet's queue of supplier product requests. Staff plane only. */
@Controller('platform/v1/product-requests')
@UseGuards(PlatformAuthGuard, PlatformPermissionGuard)
export class PlatformProductRequestsController {
  constructor(private readonly requests: PlatformProductRequestsService) {}

  @Get()
  @RequirePlatformPermission('platform.product.read')
  list(@Query() query: ListProductRequestsQueryDto) {
    return this.requests.list(query);
  }

  @Get(':id')
  @RequirePlatformPermission('platform.product.read')
  detail(@Param('id') id: string) {
    return this.requests.detail(id);
  }

  /** Add the supplier to a catalogue product, or create one for it. */
  @Post(':id/approve')
  @HttpCode(200)
  @RequirePlatformPermission('platform.catalog.manage')
  approve(@Param('id') id: string, @Body() dto: ApproveProductRequestDto) {
    return this.requests.approve(id, dto);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequirePlatformPermission('platform.catalog.manage')
  reject(@Param('id') id: string, @Body() dto: RejectProductRequestDto) {
    return this.requests.reject(id, dto);
  }
}
