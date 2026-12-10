import { TenantContextService } from '../../tenant/tenant-context.service';
import { PlatformContextService } from '../../tenant/platform-context.service';

/**
 * Who a log line is about: "which tenant, which person" on the tenant plane, "which
 * staff member" on the platform plane. The two questions an operator asks first
 * about any production request, and the only way to answer them for a read — reads
 * leave nothing in audit_log.
 *
 * Opaque ids only: they are what the audit log and the database are keyed on, and
 * they carry no personal data. Read from the same AsyncLocalStorage the context
 * middleware set, so a request rejected before authentication reads as anonymous.
 */
export type DescribeCaller = () => string;

export function callerDescriber(
  tenant: TenantContextService,
  platform: PlatformContextService,
): DescribeCaller {
  return () => {
    const staff = platform.get();
    if (staff) return `staff=${staff.employeeId}`;
    const member = tenant.get();
    if (member) return `business=${member.businessId} user=${member.userId}`;
    return 'anonymous';
  };
}
