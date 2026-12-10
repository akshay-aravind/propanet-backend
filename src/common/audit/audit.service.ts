import { Injectable } from '@nestjs/common';
import { ActorType, Prisma } from '@prisma/client';
import { TenantContextService } from '../../tenant/tenant-context.service';

export interface TenantAuditEntry {
  action: string; // e.g. "product.create"
  resource: string; // e.g. "product"
  resourceId?: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

export interface AuditRecord extends TenantAuditEntry {
  actorType: ActorType;
  actorId: string;
  // Null for a platform-plane event that touched no tenant — creating a staff
  // account, triaging an access request. The column is nullable by design, and the
  // audit_log insert policy admits a null business_id only under a platform actor.
  businessId: string | null;
  onBehalfOf?: string;
}

/**
 * The single writer to audit_log. Every mutation records who did what to which
 * resource. Writes take the caller's transaction so the audit row commits atomically
 * with the change it describes — you cannot have one without the other.
 *
 * Because it runs inside withTenant()/runWithBusiness()'s transaction, the audit_log
 * RLS WITH CHECK (business_id = current tenant) is satisfied automatically.
 */
@Injectable()
export class AuditService {
  constructor(private readonly context: TenantContextService) {}

  /** Log an action by the current tenant caller (reads userId/businessId from context). */
  async logTenantAction(
    tx: Prisma.TransactionClient,
    entry: TenantAuditEntry,
  ): Promise<void> {
    const ctx = this.context.getRequired();
    await this.record(tx, {
      ...entry,
      actorType: 'user',
      actorId: ctx.userId,
      businessId: ctx.businessId,
    });
  }

  /**
   * Log an action with an explicit actor/business. Used where there is no tenant
   * context yet (onboarding) or for non-user actors (staff, service accounts).
   */
  async record(
    tx: Prisma.TransactionClient,
    entry: AuditRecord,
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        actorType: entry.actorType,
        actorId: entry.actorId,
        onBehalfOf: entry.onBehalfOf,
        businessId: entry.businessId,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId,
        before: toJson(entry.before),
        after: toJson(entry.after),
      },
    });
  }
}

/** Normalize optional payloads to Prisma's JSON input (undefined vs DB NULL vs value). */
function toJson(
  value: Record<string, unknown> | null | undefined,
): Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.JsonNull;
  return value as Prisma.InputJsonValue;
}
