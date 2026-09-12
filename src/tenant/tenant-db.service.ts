import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantContextService } from './tenant-context.service';

/**
 * The ONLY sanctioned path to business-scoped data.
 *
 * Every call opens a database transaction and sets the transaction-local GUC
 * `app.business_id` before running the caller's work. That GUC is what the RLS
 * policies compare against, so:
 *   - queries are automatically scoped to the active tenant, and
 *   - a query that forgets its own `where business_id = ...` still returns only
 *     this tenant's rows (RLS is the backstop).
 *
 * The transaction is load-bearing, not incidental: set_config(..., true) is
 * transaction-local, which is what makes the tenant setting safe under connection
 * pooling. Never "optimize" the transaction away.
 */
@Injectable()
export class TenantDbService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly context: TenantContextService,
  ) {}

  /**
   * Run `fn` scoped to the tenant in the current AsyncLocalStorage context.
   * Throws if there is no active context (see TenantContextService.getRequired).
   */
  withTenant<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const { businessId } = this.context.getRequired();
    return this.runWithBusiness(businessId, fn);
  }

  /**
   * Run `fn` scoped to an explicit business id. Used by the onboarding path, where
   * a business is being created before any tenant token exists yet — the creating
   * transaction sets `app.business_id` to the new id so the INSERTs satisfy the
   * RLS WITH CHECK clauses. Not for general request handling; prefer withTenant().
   */
  runWithBusiness<T>(
    businessId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      // Parameterized to keep the business id out of the SQL text. The third arg
      // `true` scopes the setting to this transaction only.
      await tx.$executeRaw`SELECT set_config('app.business_id', ${businessId}, true)`;
      return fn(tx);
    });
  }

  /**
   * Run `fn` scoped to a user (not a business): sets `app.user_id`, which lets the
   * memberships RLS policy expose that user's own memberships across every business.
   * Used by the pre-tenant identity flows — membership listing and token exchange —
   * where no business has been chosen yet.
   */
  runAsUser<T>(
    userId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.user_id', ${userId}, true)`;
      return fn(tx);
    });
  }
}
