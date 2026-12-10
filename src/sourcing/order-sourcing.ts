import {
  AllocationOrigin,
  AllocationStatus,
  Prisma,
  PurchaseOrderStatus,
} from '@prisma/client';
import { AuditService } from '../common/audit/audit.service';
import { SYSTEM_ACTOR_ID } from '../tenant/platform-db.service';
import { isActivePurchaseOrder } from '../purchase-orders/purchase-order-lifecycle';
import { AllocationResult } from './allocation';

/**
 * Propanet's sourcing plan for buyer orders (order_line_allocations): which supplier
 * supplies which share of each order line, at what cost.
 *
 * A share moves through three states, and is never edited in place:
 *
 *   PLANNED ──verify (staff, with the supplier's confirmed cost)──► VERIFIED ──route──► on a purchase order
 *      └───────────── re-plan / supplier declines ─────────────► SUPERSEDED (kept as history)
 *
 * The shares planned at checkout are the order-time snapshot: what the buyer's price
 * was worked out from. Re-planning supersedes them rather than changing them, and
 * verification records the supplier's confirmed cost BESIDE the planned one, so the
 * order-time cost, the verified cost and the purchase-order cost can always be
 * compared — "why did this order's cost change" is answered by the rows themselves
 * and the audit trail.
 *
 * Platform plane only: the plan names suppliers and costs.
 */

/** Columns read for a share, with the purchase order it was issued on (if any). */
export const SHARE_FIELDS = {
  id: true,
  orderId: true,
  orderLineId: true,
  supplierBusinessId: true,
  offerId: true,
  quantity: true,
  plannedUnitCost: true,
  plannedUnitPrice: true,
  origin: true,
  status: true,
  verifiedUnitCost: true,
  verifiedAt: true,
  verifiedBy: true,
  verificationNote: true,
  purchaseOrderLineId: true,
  createdBy: true,
  createdAt: true,
  supersededAt: true,
  supersededReason: true,
  purchaseOrderLine: {
    select: {
      unitCost: true,
      purchaseOrder: { select: { id: true, reference: true, status: true } },
    },
  },
} satisfies Prisma.OrderLineAllocationSelect;

export type ShareRow = Prisma.OrderLineAllocationGetPayload<{
  select: typeof SHARE_FIELDS;
}>;

/**
 * Where a share stands:
 *   superseded — replaced or declined; history only
 *   locked     — on a purchase order its supplier has confirmed (stock committed);
 *                it cannot be re-planned, only fulfilled or cancelled with the order
 *   issued     — on a purchase order the supplier has not confirmed yet
 *   unrouted   — on no live purchase order: still Propanet's to verify and route
 */
export type ShareState = 'superseded' | 'locked' | 'issued' | 'unrouted';

export function shareState(share: ShareRow): ShareState {
  if (share.status === AllocationStatus.SUPERSEDED) return 'superseded';
  const po = share.purchaseOrderLine?.purchaseOrder;
  if (po && isActivePurchaseOrder(po.status)) {
    return po.status === PurchaseOrderStatus.ISSUED ? 'issued' : 'locked';
  }
  return 'unrouted';
}

/** The cost a share is expected to be bought at: verified, else as planned. */
export function expectedUnitCost(share: {
  verifiedUnitCost: number | null;
  plannedUnitCost: number | null;
}): number | null {
  return share.verifiedUnitCost ?? share.plannedUnitCost;
}

/** Every share of an order, oldest first, with its purchase order. */
export function loadShares(
  tx: Prisma.TransactionClient,
  orderId: string,
): Promise<ShareRow[]> {
  return tx.orderLineAllocation.findMany({
    where: { orderId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: SHARE_FIELDS,
  });
}

/**
 * Snapshot the allocation a buyer's order was priced from, as the order's first
 * plan. Runs as Propanet (systemStep) inside the buyer's checkout transaction.
 */
export async function recordCheckoutPlan(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  input: {
    orderId: string;
    userId: string;
    lines: { orderLineId: string; allocation: AllocationResult }[];
  },
): Promise<void> {
  const rows = input.lines.flatMap(({ orderLineId, allocation }) =>
    allocation.allocations.map((share) => ({
      orderId: input.orderId,
      orderLineId,
      supplierBusinessId: share.supplierBusinessId,
      offerId: share.offerId,
      quantity: share.quantity,
      plannedUnitCost: share.unitCost,
      plannedUnitPrice: share.unitPrice,
      origin: AllocationOrigin.CHECKOUT,
      status: AllocationStatus.PLANNED,
      createdBy: input.userId,
    })),
  );
  if (rows.length === 0) return;
  await tx.orderLineAllocation.createMany({ data: rows });

  // Which supplier would supply what, at what cost, is Propanet's own record: a
  // platform event, in nobody's tenant feed.
  await audit.record(tx, {
    actorType: 'system',
    actorId: SYSTEM_ACTOR_ID,
    businessId: null,
    action: 'order.sourcing.plan',
    resource: 'order',
    resourceId: input.orderId,
    after: {
      origin: AllocationOrigin.CHECKOUT,
      shares: rows.map((row) => ({
        orderLineId: row.orderLineId,
        supplierBusinessId: row.supplierBusinessId,
        offerId: row.offerId,
        quantity: row.quantity,
        unitCost: row.plannedUnitCost,
        unitPrice: row.plannedUnitPrice,
      })),
    },
  });
}
