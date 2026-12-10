import { AuthzService } from './authz.service';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { TenantContext } from '../tenant/tenant-context';

/**
 * Grant caching + permsVersion invalidation, with the tenant DB stubbed. Proves that
 * a role change (modeled as a permsVersion bump) is reflected without a stale hit, and
 * that resolution is only paid once per (membership, permsVersion).
 */
describe('AuthzService grant cache', () => {
  let ctx: TenantContext;
  let findManyMock: jest.Mock;
  let service: AuthzService;

  const context = {
    getRequired: () => ctx,
  } as unknown as TenantContextService;

  beforeEach(() => {
    ctx = {
      userId: 'u1',
      businessId: 'b1',
      membershipId: 'm1',
      permsVersion: 1,
      canBuy: true,
      canSell: false,
    };

    // Each membershipRole row → role.permissions[].permissionCode
    findManyMock = jest.fn().mockResolvedValue([
      {
        scope: null,
        role: { permissions: [{ permissionCode: 'product.read' }] },
      },
    ]);

    const tenantDb = {
      withTenant: (fn: (tx: unknown) => unknown) =>
        Promise.resolve(fn({ membershipRole: { findMany: findManyMock } })),
    } as unknown as TenantDbService;

    service = new AuthzService(context, tenantDb);
  });

  it('resolves a grant and answers can()', async () => {
    expect(await service.can('product.read')).toBe(true);
    expect(await service.can('product.delete')).toBe(false);
  });

  it('caches per (membership, permsVersion) — resolves once', async () => {
    await service.getGrant();
    await service.getGrant();
    expect(findManyMock).toHaveBeenCalledTimes(1);
  });

  it('re-resolves when permsVersion changes (role change took effect)', async () => {
    await service.getGrant(); // v1 → 1 call
    ctx = { ...ctx, permsVersion: 2 };
    await service.getGrant(); // v2 → new key, 2nd call
    expect(findManyMock).toHaveBeenCalledTimes(2);
  });

  it('invalidate() drops cached grants for a membership', async () => {
    await service.getGrant(); // 1 call, cached
    service.invalidate('m1');
    await service.getGrant(); // cache cleared → 2nd call
    expect(findManyMock).toHaveBeenCalledTimes(2);
  });
});
