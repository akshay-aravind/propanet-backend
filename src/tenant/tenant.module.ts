import { Global, Module } from '@nestjs/common';
import { TenantContextService } from './tenant-context.service';
import { TenantDbService } from './tenant-db.service';
import { PlatformContextService } from './platform-context.service';
import { PlatformDbService } from './platform-db.service';

// Global: the request-scoped context holders and the two DB accessors (tenant plane
// and platform plane) are needed across every module that touches data.
@Global()
@Module({
  providers: [
    TenantContextService,
    TenantDbService,
    PlatformContextService,
    PlatformDbService,
  ],
  exports: [
    TenantContextService,
    TenantDbService,
    PlatformContextService,
    PlatformDbService,
  ],
})
export class TenantModule {}
