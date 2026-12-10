import { Module } from '@nestjs/common';
import { BusinessProfileController } from './business-profile.controller';
import { BusinessesService } from './businesses.service';
import {
  SupportGrantsController,
  SupportGrantsService,
} from './support-grants.controller';

// A tenant reads and edits its OWN profile, and reads the support access Propanet
// has opened into its account. Creating a business is not here and never was a
// tenant action — Propanet onboards its customers (see PlatformProvisioningService),
// so there is no route on this plane that brings a business into existence.
@Module({
  controllers: [BusinessProfileController, SupportGrantsController],
  providers: [BusinessesService, SupportGrantsService],
})
export class BusinessesModule {}
