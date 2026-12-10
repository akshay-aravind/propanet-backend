import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

import { loadConfig, validateEnv } from './config/configuration';

import { PrismaModule } from './prisma/prisma.module';
import { TenantModule } from './tenant/tenant.module';
import { AuthzModule } from './authz/authz.module';
import { AuditModule } from './common/audit/audit.module';
import { AuthModule } from './auth/auth.module';

import { HealthModule } from './health/health.module';
import { BusinessesModule } from './businesses/businesses.module';
import { MembershipsModule } from './memberships/memberships.module';
import { ProductsModule } from './products/products.module';
import { CatalogModule } from './catalog/catalog.module';
import { ProcurementModule } from './procurement/procurement.module';
import { OrdersModule } from './orders/orders.module';
import { InvoicesModule } from './invoices/invoices.module';
import { ReportsModule } from './reports/reports.module';
import { PlatformModule } from './platform/platform.module';
import { SourcingModule } from './sourcing/sourcing.module';
import { ProductRequestsModule } from './product-requests/product-requests.module';
import { ProductRequestsController } from './product-requests/product-requests.controller';
import { PlatformProductRequestsController } from './product-requests/platform-product-requests.controller';
import { OfferAdminController } from './sourcing/offer-admin.controller';
import { PurchaseOrdersModule } from './purchase-orders/purchase-orders.module';
import { PayablesModule } from './payables/payables.module';
import { WorkModule } from './work/work.module';

import { RequestIdMiddleware } from './common/http/request-id.middleware';
import { TenantContextMiddleware } from './auth/middleware/tenant-context.middleware';
import { PlatformContextMiddleware } from './platform/platform-context.middleware';

import { ProductsController } from './products/products.controller';
import { MembershipsController } from './memberships/memberships.controller';
import { BusinessProfileController } from './businesses/business-profile.controller';
import { CatalogController } from './catalog/catalog.controller';
import { ProcurementController } from './procurement/procurement.controller';
import { OrdersController } from './orders/orders.controller';
import { InvoicesController } from './invoices/invoices.controller';
import { ReportsController } from './reports/reports.controller';
import { SupportGrantsController } from './businesses/support-grants.controller';
import { PurchaseOrdersController } from './purchase-orders/purchase-orders.controller';
import { PlatformFulfilmentController } from './purchase-orders/platform-fulfilment.controller';
import {
  PayablesController,
  PlatformPayablesController,
} from './payables/payables.controller';
import { PlatformInvoicesController } from './invoices/platform-invoices.controller';
import { CatalogAdminController } from './sourcing/catalog-admin.controller';
import { WorkController } from './work/work.controller';
import {
  PlatformAuthController,
  PlatformController,
} from './platform/platform.controller';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
      load: [loadConfig],
    }),
    // Baseline global rate limit; auth routes tighten it further via @Throttle.
    // Skipped only under NODE_ENV=test: the e2e suite signs in dozens of users from
    // one address, which is exactly what the login limit exists to stop.
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 100 }],
      skipIf: () => process.env.NODE_ENV === 'test',
    }),

    // Global infrastructure (each is @Global): raw client, tenant + platform
    // context, authz, audit.
    PrismaModule,
    TenantModule,
    AuthzModule,
    AuditModule,
    AuthModule,
    // Durable background work (the outbox) and the scheduler. Global, so any
    // module enqueues work inside its own transaction.
    WorkModule,

    // Operational.
    HealthModule,

    // Tenant-plane feature modules.
    BusinessesModule,
    MembershipsModule,
    ProductsModule,
    CatalogModule,
    ProcurementModule,
    OrdersModule,
    InvoicesModule,
    ReportsModule,

    // The commercial model: Propanet's catalogue and pricing, its quotes to buyers,
    // its purchase orders to suppliers and what it owes them.
    SourcingModule,
    ProductRequestsModule,
    PurchaseOrdersModule,
    PayablesModule,

    // Propanet's own staff plane.
    PlatformModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Every request gets an id first, so even a request rejected by a context
    // middleware below is traceable in the logs.
    consumer.apply(RequestIdMiddleware).forRoutes('*');

    // Tenant context for the fully tenant-scoped controllers.
    //
    // What is deliberately NOT here: HealthController, which must answer without
    // credentials, and the two unauthenticated/pre-tenant routes — /auth/* and the
    // public contact form — which by definition have no tenant to resolve.
    consumer
      .apply(TenantContextMiddleware)
      .forRoutes(
        ProductsController,
        MembershipsController,
        BusinessProfileController,
        CatalogController,
        ProcurementController,
        OrdersController,
        InvoicesController,
        ReportsController,
        SupportGrantsController,
        PurchaseOrdersController,
        PayablesController,
        ProductRequestsController,
      );

    // Staff context. A separate middleware on a separate token audience: the two
    // planes never share a context, so a tenant token cannot reach a staff route
    // even if one were mounted at the wrong path.
    //
    // AccessRequestsController is excluded — it is the public contact form and has
    // no caller to identify.
    //
    // PlatformAuthController is NOT excluded wholesale, only its login route.
    // `/auth/login` must run before any context exists (it is what issues the token),
    // but `/auth/me` reports the signed-in staff member's permissions, which only
    // this middleware resolves. Excluding the whole controller made `me` throw
    // "No platform context" — and because the SPA calls it immediately after signing
    // in, that broke staff login in the browser entirely.
    consumer
      .apply(PlatformContextMiddleware)
      .exclude('platform/v1/auth/login')
      .forRoutes(
        PlatformController,
        PlatformAuthController,
        PlatformFulfilmentController,
        PlatformInvoicesController,
        PlatformPayablesController,
        CatalogAdminController,
        OfferAdminController,
        WorkController,
        PlatformProductRequestsController,
      );
  }
}
