import { Global, Module } from '@nestjs/common';
import { AuthzService } from './authz.service';
import { PermissionGuard } from './permission.guard';

// Global so any tenant module can inject AuthzService and use PermissionGuard.
@Global()
@Module({
  providers: [AuthzService, PermissionGuard],
  exports: [AuthzService, PermissionGuard],
})
export class AuthzModule {}
