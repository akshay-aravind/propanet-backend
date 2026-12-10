import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformContextService } from './platform-context.service';

/**
 * The actor id used when Propanet acts on its own with no human involved. A
 * reserved literal rather than a real employee id, so an automated decision is never
 * mistaken for someone's. Pairs with ActorType.system in the audit log.
 */
export const SYSTEM_ACTOR_ID = 'system';

/**
 * The sanctioned path to data for Propanet's own STAFF.
 *
 * The tenant plane and the platform plane never share a code path: tenant requests
 * go through TenantDbService.withTenant(), staff requests come here. Both work the
 * same way — open a transaction, set a transaction-local GUC, let RLS do the rest —
 * but they set different GUCs and therefore reach different policies.
 *
 * Two access shapes, deliberately unequal in power:
 *
 *   withPlatform()   sets `app.platform_actor`. The policies keyed on it are
 *                    FOR SELECT on tenant-owned tables, so this is oversight: staff
 *                    can read across tenants and cannot write to a tenant's own
 *                    records. The exceptions are `orders`, `order_lines`,
 *                    `invoices` and `rfq_invitations` — documents where Propanet is
 *                    the merchant of record and routing/billing is its own job, not
 *                    an intrusion into a tenant's data.
 *
 *   withSupportGrant() sets `app.business_id` as well, so the staff member acts
 *                    inside one tenant exactly as that tenant would, under a
 *                    time-boxed, ticket-coded SupportAccessGrant. This is the ONLY
 *                    way staff reach a tenant's private records, and every write is
 *                    audited as actor_type=employee with on_behalf_of set.
 *
 *   withProvisioning() sets both GUCs as well, but for the one relationship Propanet
 *                    owns outright: the customer account itself. Creating a business,
 *                    its people and their roles is not reaching into a tenant's data —
 *                    it is Propanet writing the record that makes the tenant exist,
 *                    the same class of exemption as routing an order or raising an
 *                    invoice. Confined to identity and membership rows by the service
 *                    that calls it, and every write it makes is audited.
 *
 *   runAsSystem()    Propanet acting on its own with no human behind it (routing,
 *                    the scheduler's sweeps).
 *
 *   systemStep()     Propanet's side of a tenant's action, inside that tenant's
 *                    transaction — keeping the buyer's order and the supplier's
 *                    purchase order in step atomically. See the method.
 *
 * There is no other option. If a staff feature seems to need one, it is a sign the
 * feature belongs on one side of that line and has not been decided yet.
 */
@Injectable()
export class PlatformDbService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly context: PlatformContextService,
  ) {}

  /**
   * Cross-tenant read access for the staff member in the current context.
   * Throws if called outside an authenticated platform request.
   */
  withPlatform<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const { employeeId } = this.context.getRequired();
    return this.runAsPlatform(employeeId, fn);
  }

  /**
   * Act inside one business under a support grant. Sets BOTH GUCs: the tenant scope
   * (so ordinary tenant policies admit the work) and the platform actor (so the
   * action is attributable to a staff member, not to the tenant's own users).
   *
   * The caller is responsible for having validated the grant — that it exists, has
   * not expired, and permits writes if this is a write. SupportAccessService does
   * that check and is the only thing that should call this.
   */
  withSupportGrant<T>(
    businessId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const { employeeId } = this.context.getRequired();
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.platform_actor', ${employeeId}, true)`;
      await tx.$executeRaw`SELECT set_config('app.business_id', ${businessId}, true)`;
      return fn(tx);
    });
  }

  /**
   * Provision inside a business Propanet is creating or administering: its people,
   * their memberships and their roles.
   *
   * Same two GUCs as withSupportGrant, and deliberately a separate method rather than
   * a flag on it, because the justification is different and should not be borrowable.
   * A support grant is consent to touch a customer's OWN data, so it is time-boxed and
   * ticket-coded. This is not that: Propanet is a closed marketplace where accounts are
   * provisioned, never self-served, so the account record — who belongs to which
   * business, with what role — is Propanet's own from the start. There is no grant to
   * check because there is no tenant whose consent it would be.
   *
   * The businessId may be one that does not exist yet: onboarding generates the id,
   * sets it here, and inserts the business inside this transaction so the row satisfies
   * its own WITH CHECK.
   *
   * Narrow by convention, not by RLS: the policies this opens would admit any write
   * into that tenant, so the ONLY caller is PlatformProvisioningService, which touches
   * identity and membership rows and nothing else. Anything a staff member needs to do
   * to a tenant's business data still goes through a SupportAccessGrant.
   */
  withProvisioning<T>(
    businessId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const { employeeId } = this.context.getRequired();
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.platform_actor', ${employeeId}, true)`;
      await tx.$executeRaw`SELECT set_config('app.business_id', ${businessId}, true)`;
      return fn(tx);
    });
  }

  /**
   * Propanet acting automatically, with no human behind it — today, routing a newly
   * published RFQ to suppliers who can quote on it.
   *
   * This is genuinely the platform acting, so it takes the platform scope, but the
   * actor is recorded as `system` rather than a fabricated employee id so the audit
   * trail never implies a person made the decision. It is deliberately narrow: the
   * only callers should be automated Propanet-owned routing, never a tenant flow
   * reaching for privilege it was not granted.
   */
  runAsSystem<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.runAsPlatform(SYSTEM_ACTOR_ID, fn);
  }

  /**
   * Propanet's side of a tenant's action, inside the tenant's own transaction.
   *
   * Propanet is the merchant of record, so a buyer and a supplier never share a
   * document: each moves its own, and Propanet keeps the other side in step. When a
   * supplier confirms its purchase order, the buyer's order must become confirmed in
   * the SAME transaction — or a buyer cancelling at that moment could leave a
   * confirmed purchase order under a cancelled order. Neither party's context can
   * write the other's document, so this switches the transaction to the `system`
   * actor for the step and back again afterwards.
   *
   * The rules that keep this narrow (every caller must follow them):
   *   1. The caller has ALREADY authorised the tenant's action under the tenant's own
   *      scope — read the document through RLS, checked the permission, made its
   *      own compare-and-set. The step only follows from that.
   *   2. Every row the step writes is addressed by ids the tenant-scoped part
   *      resolved (the order this purchase order belongs to), never by input.
   *   3. The step audits what it did as actor `system`.
   *
   * It is not a way to read across tenants on a tenant's behalf: nothing the step
   * reads may be returned to the caller unless the caller could read it anyway.
   */
  async systemStep<T>(
    tx: Prisma.TransactionClient,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const [previous] = await tx.$queryRaw<
      { business: string | null; actor: string | null }[]
    >`
      SELECT current_setting('app.business_id', true) AS business,
             current_setting('app.platform_actor', true) AS actor
    `;
    await tx.$executeRaw`
      SELECT set_config('app.business_id', '', true),
             set_config('app.platform_actor', ${SYSTEM_ACTOR_ID}, true)
    `;
    const restore = () => tx.$executeRaw`
      SELECT set_config('app.business_id', ${previous?.business ?? ''}, true),
             set_config('app.platform_actor', ${previous?.actor ?? ''}, true)
    `;

    let result: T;
    try {
      result = await fn(tx);
    } catch (error) {
      // Put the tenant's scope back so a caller that recovers from the error cannot
      // carry on as `system`. If the database already aborted the transaction the
      // restore fails too; the transaction is rolling back anyway, so the original
      // error is the one worth reporting.
      await restore().catch(() => undefined);
      throw error;
    }
    await restore();
    return result;
  }

  /**
   * Platform scope for an explicit employee id. Used by the platform login flow,
   * which must read employee rows before a context exists. Prefer withPlatform().
   */
  runAsPlatform<T>(
    employeeId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      // Parameterized, and transaction-local (third argument `true`) so the setting
      // cannot leak to the next request sharing this pooled connection.
      await tx.$executeRaw`SELECT set_config('app.platform_actor', ${employeeId}, true)`;
      return fn(tx);
    });
  }
}
