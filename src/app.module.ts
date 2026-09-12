import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

import { AppController } from './app.controller';
import { AppService } from './app.service';
import { loadConfig, validateEnv } from './config/configuration';

import { PrismaModule } from './prisma/prisma.module';
import { TenantModule } from './tenant/tenant.module';
import { AuthzModule } from './authz/authz.module';
import { AuditModule } from './common/audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { BusinessesModule } from './businesses/businesses.module';
import { MembershipsModule } from './memberships/memberships.module';
import { ProductsModule } from './products/products.module';

import { TenantContextMiddleware } from './auth/middleware/tenant-context.middleware';
import { ProductsController } from './products/products.controller';
import { MembershipsController } from './memberships/memberships.controller';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
      load: [loadConfig],
    }),
    // Baseline global rate limit; auth routes tighten it further via @Throttle.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),

    // Global infrastructure (each is @Global): raw client, tenant context, authz, audit.
    PrismaModule,
    TenantModule,
    AuthzModule,
    AuditModule,
    AuthModule,

    // Feature modules.
    BusinessesModule,
    MembershipsModule,
    ProductsModule,
  ],
  controllers: [AppController],
  providers: [AppService, { provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Establish tenant context for the fully tenant-scoped controllers only.
    // Onboarding (BusinessesController) is intentionally excluded — it runs on an
    // identity token, before any business/tenant token exists.
    consumer
      .apply(TenantContextMiddleware)
      .forRoutes(ProductsController, MembershipsController);
  }
}
