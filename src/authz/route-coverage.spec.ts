import 'reflect-metadata';
import { Type } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { PermissionGuard } from './permission.guard';
import {
  ANY_MEMBER_KEY,
  REQUIRE_PERMISSION_KEY,
} from './require-permission.decorator';
import {
  ANY_STAFF_KEY,
  PlatformPermissionGuard,
  REQUIRE_PLATFORM_PERMISSION_KEY,
} from '../platform/platform-authz';
import { PlatformAuthGuard } from '../auth/guards/platform-auth.guard';
import { TenantAuthGuard } from '../auth/guards/tenant-auth.guard';
import { AuthModule } from '../auth/auth.module';
import { HealthModule } from '../health/health.module';
import { BusinessesModule } from '../businesses/businesses.module';
import { MembershipsModule } from '../memberships/memberships.module';
import { ProductsModule } from '../products/products.module';
import { CatalogModule } from '../catalog/catalog.module';
import { ProcurementModule } from '../procurement/procurement.module';
import { OrdersModule } from '../orders/orders.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { ReportsModule } from '../reports/reports.module';
import { PlatformModule } from '../platform/platform.module';
import { SourcingModule } from '../sourcing/sourcing.module';
import { ProductRequestsModule } from '../product-requests/product-requests.module';
import { PurchaseOrdersModule } from '../purchase-orders/purchase-orders.module';
import { PayablesModule } from '../payables/payables.module';
import { WorkModule } from '../work/work.module';

/**
 * Every route is authorised on purpose.
 *
 * The permission guards fail closed at runtime; this proves it at build time, for
 * every route in every feature module: a route behind a tenant or staff guard names
 * its permission or is marked open deliberately, and a route behind no guard at all
 * is one of the few known public ones. A new controller that forgets its decorators
 * fails here instead of shipping.
 */
const FEATURE_MODULES = [
  AuthModule,
  HealthModule,
  BusinessesModule,
  MembershipsModule,
  ProductsModule,
  CatalogModule,
  ProcurementModule,
  OrdersModule,
  InvoicesModule,
  ReportsModule,
  PlatformModule,
  SourcingModule,
  ProductRequestsModule,
  PurchaseOrdersModule,
  PayablesModule,
  WorkModule,
];

/** Routes deliberately reachable without a permission guard (METHOD path). */
const PUBLIC_ROUTES = new Set([
  'POST /auth/login',
  'POST /auth/refresh',
  'POST /auth/logout',
  'GET /auth/memberships',
  'POST /auth/token',
  'POST /platform/v1/auth/login',
  'GET /platform/v1/auth/me',
  'POST /access-requests',
  'GET /health',
  'GET /health/live',
  'GET /health/ready',
]);

const HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'ALL',
  'OPTIONS',
  'HEAD',
];

function controllersOf(modules: Type[]): Type[] {
  const seen = new Set<Type>();
  const controllers = new Set<Type>();
  const visit = (mod: unknown) => {
    if (typeof mod !== 'function' || seen.has(mod as Type)) return;
    seen.add(mod as Type);
    for (const c of (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, mod) ??
      []) as Type[]) {
      controllers.add(c);
    }
    for (const imported of (Reflect.getMetadata(MODULE_METADATA.IMPORTS, mod) ??
      []) as unknown[]) {
      visit(imported);
    }
  };
  modules.forEach(visit);
  return [...controllers];
}

interface Route {
  id: string;
  guards: unknown[];
  handler: object;
  controller: Type;
}

function routesOf(controller: Type): Route[] {
  const base = String(Reflect.getMetadata(PATH_METADATA, controller) ?? '');
  const classGuards = (Reflect.getMetadata(GUARDS_METADATA, controller) ??
    []) as unknown[];
  const proto = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor')
    .map((name) => proto[name])
    .filter(
      (handler): handler is object =>
        typeof handler === 'function' &&
        Reflect.getMetadata(METHOD_METADATA, handler) !== undefined,
    )
    .map((handler) => {
      const method =
        HTTP_METHODS[Reflect.getMetadata(METHOD_METADATA, handler) as number];
      const path = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '');
      const full =
        `/${[base, path].filter((p) => p && p !== '/').join('/')}`.replace(
          /\/+/g,
          '/',
        );
      return {
        id: `${method} ${full}`,
        guards: [
          ...classGuards,
          ...((Reflect.getMetadata(GUARDS_METADATA, handler) ??
            []) as unknown[]),
        ],
        handler,
        controller,
      };
    });
}

const meta = (key: string, route: Route): unknown =>
  Reflect.getMetadata(key, route.handler) ??
  Reflect.getMetadata(key, route.controller);

describe('route authorisation coverage', () => {
  const routes = controllersOf(FEATURE_MODULES).flatMap(routesOf);

  it('finds the whole API', () => {
    // A sanity floor, so a broken walk cannot pass vacuously.
    expect(routes.length).toBeGreaterThan(100);
  });

  it('names a permission (or is deliberately open) on every tenant route', () => {
    const missing = routes
      .filter((r) => r.guards.includes(PermissionGuard))
      .filter(
        (r) => !meta(REQUIRE_PERMISSION_KEY, r) && !meta(ANY_MEMBER_KEY, r),
      )
      .map((r) => r.id);
    expect(missing).toEqual([]);
  });

  it('names a permission (or is deliberately open) on every staff route', () => {
    const missing = routes
      .filter((r) => r.guards.includes(PlatformPermissionGuard))
      .filter(
        (r) =>
          !meta(REQUIRE_PLATFORM_PERMISSION_KEY, r) && !meta(ANY_STAFF_KEY, r),
      )
      .map((r) => r.id);
    expect(missing).toEqual([]);
  });

  it('puts the tenant and staff guards together, never one without the other', () => {
    for (const route of routes) {
      if (route.guards.includes(TenantAuthGuard)) {
        expect([route.id, route.guards.includes(PermissionGuard)]).toEqual([
          route.id,
          true,
        ]);
      }
      if (route.guards.includes(PlatformPermissionGuard)) {
        expect([route.id, route.guards.includes(PlatformAuthGuard)]).toEqual([
          route.id,
          true,
        ]);
      }
    }
  });

  it('leaves only the known public routes unguarded', () => {
    const unguarded = routes
      .filter(
        (r) =>
          !r.guards.includes(PermissionGuard) &&
          !r.guards.includes(PlatformPermissionGuard),
      )
      .map((r) => r.id)
      .filter((id) => !PUBLIC_ROUTES.has(id));
    expect(unguarded).toEqual([]);
  });

  it('never mounts a staff route under the tenant API, or the reverse', () => {
    for (const route of routes) {
      const path = route.id.split(' ')[1];
      if (route.guards.includes(PermissionGuard)) {
        expect(path.startsWith('/api/v1/')).toBe(true);
      }
      if (route.guards.includes(PlatformPermissionGuard)) {
        expect(path.startsWith('/platform/v1/')).toBe(true);
      }
    }
  });
});
