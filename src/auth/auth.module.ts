import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { TokenService } from './tokens/token.service';
import { IdentityAuthGuard } from './guards/identity-auth.guard';
import { TenantAuthGuard } from './guards/tenant-auth.guard';
import { PlatformAuthGuard } from './guards/platform-auth.guard';

/**
 * Global so guards and TokenService are injectable across modules (the tenant
 * middleware, platform routes, etc.) without re-importing. Secrets are read per-sign
 * inside TokenService, so JwtModule needs no static secret here.
 */
@Global()
@Module({
  imports: [JwtModule.register({})],
  providers: [
    AuthService,
    TokenService,
    IdentityAuthGuard,
    TenantAuthGuard,
    PlatformAuthGuard,
  ],
  controllers: [AuthController],
  exports: [
    TokenService,
    IdentityAuthGuard,
    TenantAuthGuard,
    PlatformAuthGuard,
  ],
})
export class AuthModule {}
