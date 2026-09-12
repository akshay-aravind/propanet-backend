import { Global, Module } from '@nestjs/common';
import { TenantContextService } from './tenant-context.service';
import { TenantDbService } from './tenant-db.service';

// Global: tenant context + the withTenant() accessor are needed across every
// business-scoped module.
@Global()
@Module({
  providers: [TenantContextService, TenantDbService],
  exports: [TenantContextService, TenantDbService],
})
export class TenantModule {}
