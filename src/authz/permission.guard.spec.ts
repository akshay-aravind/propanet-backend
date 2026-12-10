import { ExecutionContext, ForbiddenException, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';
import { AnyMember, RequirePermission } from './require-permission.decorator';
import { AuthzService } from './authz.service';
import {
  AnyStaff,
  PlatformPermissionGuard,
  RequirePlatformPermission,
} from '../platform/platform-authz';
import { PlatformContextService } from '../tenant/platform-context.service';

class Routes {
  @RequirePermission('order.read')
  guarded() {}

  @AnyMember()
  open() {}

  forgotten() {}

  @RequirePlatformPermission('platform.order.read')
  staffGuarded() {}

  @AnyStaff()
  staffOpen() {}
}

function contextFor(handler: keyof Routes): ExecutionContext {
  return {
    getHandler: () => Routes.prototype[handler],
    getClass: () => Routes,
  } as unknown as ExecutionContext;
}

describe('permission guards fail closed', () => {
  const reflector = new Reflector();

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  describe('tenant plane', () => {
    const authz = {
      can: jest.fn((code: string) => Promise.resolve(code === 'order.read')),
    } as unknown as AuthzService;
    const guard = new PermissionGuard(reflector, authz);

    it('admits a member holding the declared permission', async () => {
      await expect(guard.canActivate(contextFor('guarded'))).resolves.toBe(
        true,
      );
    });

    it('admits any member on a route marked open, without asking authz', async () => {
      await expect(guard.canActivate(contextFor('open'))).resolves.toBe(true);
    });

    it('refuses a route that declares nothing', async () => {
      await expect(
        guard.canActivate(contextFor('forgotten')),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('staff plane', () => {
    const platformContext = new PlatformContextService();
    const guard = new PlatformPermissionGuard(reflector, platformContext);
    const asStaff = <T>(permissions: string[], fn: () => T) =>
      platformContext.run(
        {
          employeeId: 'e1',
          email: 'ops@propanet.ae',
          permissions: new Set(permissions),
        },
        fn,
      );

    it('admits staff holding the declared permission, and no one else', () => {
      expect(
        asStaff(['platform.order.read'], () =>
          guard.canActivate(contextFor('staffGuarded')),
        ),
      ).toBe(true);
      expect(() =>
        asStaff([], () => guard.canActivate(contextFor('staffGuarded'))),
      ).toThrow(ForbiddenException);
    });

    it('admits any staff member on a route marked open', () => {
      expect(
        asStaff([], () => guard.canActivate(contextFor('staffOpen'))),
      ).toBe(true);
    });

    it('refuses a staff route that declares nothing', () => {
      expect(() =>
        asStaff(['platform.order.read'], () =>
          guard.canActivate(contextFor('forgotten')),
        ),
      ).toThrow(ForbiddenException);
    });
  });
});
