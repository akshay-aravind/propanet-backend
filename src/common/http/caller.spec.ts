import { TenantContextService } from '../../tenant/tenant-context.service';
import { PlatformContextService } from '../../tenant/platform-context.service';
import { callerDescriber } from './caller';

describe('callerDescriber', () => {
  const tenant = new TenantContextService();
  const platform = new PlatformContextService();
  const describeCaller = callerDescriber(tenant, platform);

  it('names the business and the person on the tenant plane', () => {
    const line = tenant.run(
      {
        userId: 'u1',
        businessId: 'b1',
        membershipId: 'm1',
        permsVersion: 1,
        canBuy: true,
        canSell: false,
      },
      describeCaller,
    );
    expect(line).toBe('business=b1 user=u1');
  });

  it('names the staff member on the platform plane', () => {
    const line = platform.run(
      { employeeId: 'e1', email: 'ops@propanet.ae', permissions: new Set() },
      describeCaller,
    );
    // Ids only: an email is personal data and has no place in an access log.
    expect(line).toBe('staff=e1');
  });

  it('reads as anonymous before anyone is authenticated', () => {
    expect(describeCaller()).toBe('anonymous');
  });
});
