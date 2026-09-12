import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { BusinessesService } from './businesses.service';
import { CreateBusinessDto } from './dto/create-business.dto';
import { IdentityAuthGuard } from '../auth/guards/identity-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { IdentityPrincipal } from '../auth/auth-request';

/**
 * Onboarding lives under the tenant API path but is guarded by the IDENTITY token
 * (the caller has no membership in a business that doesn't exist yet). It is
 * deliberately excluded from the tenant-context middleware — see AppModule.
 */
@Controller('api/v1/businesses')
export class BusinessesController {
  constructor(private readonly businessesService: BusinessesService) {}

  @Post()
  @UseGuards(IdentityAuthGuard)
  create(
    @CurrentUser() user: IdentityPrincipal,
    @Body() dto: CreateBusinessDto,
  ) {
    // After this returns, the caller exchanges their identity token for a
    // tenant-scoped token via POST /auth/token with the returned business id.
    return this.businessesService.createBusiness(user.userId, dto);
  }
}
