import { Module } from '@nestjs/common';
import {
  AccessRequestsController,
  PlatformAuthController,
  PlatformController,
} from './platform.controller';
import { PlatformAuthService } from './platform-auth.service';
import { PlatformOversightService } from './platform-oversight.service';
import { PlatformMetricsService } from './platform-metrics.service';
import { SupportAccessService } from './support-access.service';
import { PlatformProvisioningService } from './platform-provisioning.service';
import { PlatformEmployeesService } from './platform-employees.service';
import { AccessRequestsService } from './access-requests.service';
import { AuditFeedService } from './audit-feed.service';
import { BusinessActivityService } from './business-activity.service';
import { PlatformPermissionGuard } from './platform-authz';

/**
 * Propanet's own staff plane: sign-in, onboarding, oversight, support access and the
 * audit trail. The commercial desks — catalogue and pricing (SourcingModule), request
 * quoting (QuotesModule), fulfilment (PurchaseOrdersModule), billing (InvoicesModule,
 * PayablesModule) — carry their own staff controllers beside the tenant ones, so the
 * staff and tenant sides of each document are one service each.
 */
@Module({
  controllers: [
    PlatformAuthController,
    AccessRequestsController,
    PlatformController,
  ],
  providers: [
    PlatformAuthService,
    PlatformOversightService,
    PlatformMetricsService,
    SupportAccessService,
    PlatformProvisioningService,
    PlatformEmployeesService,
    AccessRequestsService,
    AuditFeedService,
    BusinessActivityService,
    PlatformPermissionGuard,
  ],
})
export class PlatformModule {}
