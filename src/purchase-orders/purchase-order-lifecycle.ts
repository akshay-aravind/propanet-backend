import { OrderStatus, PurchaseOrderStatus } from '@prisma/client';

/**
 * Who moves a purchase order: the supplier it was issued to, or Propanet.
 */
export type PurchaseOrderActor = 'supplier' | 'platform';

/**
 * The purchase-order state machine, as data — the supplier side of fulfilment.
 *
 *   ISSUED ─confirm→ CONFIRMED ─pack→ PACKED ─dispatch→ OUT_FOR_DELIVERY ─→ DELIVERED
 *     │ decline (supplier, with a reason) → DECLINED   ── its share goes back to routing
 *     └ cancel (Propanet only) → CANCELLED              ── re-routed, or the order cancelled
 *
 * Confirming commits the supplier's stock; cancelling after that releases it. A
 * DELIVERED purchase order raises Propanet's payable to the supplier.
 *
 * CANCELLED is listed for Propanet but never requested as a bare status: a purchase
 * order is cancelled BECAUSE its order was cancelled or re-routed, and those actions
 * say which. The controllers refuse it directly, like ASSIGNED on the order.
 */
const TRANSITIONS: Partial<
  Record<
    PurchaseOrderStatus,
    Partial<Record<PurchaseOrderStatus, readonly PurchaseOrderActor[]>>
  >
> = {
  [PurchaseOrderStatus.ISSUED]: {
    [PurchaseOrderStatus.CONFIRMED]: ['supplier', 'platform'],
    [PurchaseOrderStatus.DECLINED]: ['supplier'],
    [PurchaseOrderStatus.CANCELLED]: ['platform'],
  },
  [PurchaseOrderStatus.CONFIRMED]: {
    [PurchaseOrderStatus.PACKED]: ['supplier', 'platform'],
    [PurchaseOrderStatus.CANCELLED]: ['platform'],
  },
  [PurchaseOrderStatus.PACKED]: {
    [PurchaseOrderStatus.OUT_FOR_DELIVERY]: ['supplier', 'platform'],
    [PurchaseOrderStatus.CANCELLED]: ['platform'],
  },
  [PurchaseOrderStatus.OUT_FOR_DELIVERY]: {
    [PurchaseOrderStatus.DELIVERED]: ['supplier', 'platform'],
    [PurchaseOrderStatus.CANCELLED]: ['platform'],
  },
};

export function canTransitionPurchaseOrder(
  from: PurchaseOrderStatus,
  to: PurchaseOrderStatus,
  actor: PurchaseOrderActor,
): boolean {
  return TRANSITIONS[from]?.[to]?.includes(actor) ?? false;
}

/**
 * The moves a caller may REQUEST from here. CANCELLED is excluded for everyone — it
 * follows from cancelling or re-routing the order, never from a button on the
 * purchase order.
 */
export function requestablePurchaseOrderMoves(
  from: PurchaseOrderStatus,
  actor: PurchaseOrderActor,
): PurchaseOrderStatus[] {
  const next = TRANSITIONS[from];
  if (!next) return [];
  return (Object.keys(next) as PurchaseOrderStatus[]).filter(
    (to) => to !== PurchaseOrderStatus.CANCELLED && next[to]?.includes(actor),
  );
}

/** Active = still owed fulfilment or fulfilled; not declined or cancelled. */
export function isActivePurchaseOrder(status: PurchaseOrderStatus): boolean {
  return (
    status !== PurchaseOrderStatus.DECLINED &&
    status !== PurchaseOrderStatus.CANCELLED
  );
}

/** Confirming is the supplier accepting the work, and is what commits its stock. */
export function commitsStock(to: PurchaseOrderStatus): boolean {
  return to === PurchaseOrderStatus.CONFIRMED;
}

/** Cancelling after confirmation gives the committed stock back. */
export function releasesStock(
  from: PurchaseOrderStatus,
  to: PurchaseOrderStatus,
): boolean {
  if (to !== PurchaseOrderStatus.CANCELLED) return false;
  return (
    from === PurchaseOrderStatus.CONFIRMED ||
    from === PurchaseOrderStatus.PACKED ||
    from === PurchaseOrderStatus.OUT_FOR_DELIVERY
  );
}

/** A decline is refused without a reason, so Propanet knows what to route around. */
export function needsReason(to: PurchaseOrderStatus): boolean {
  return (
    to === PurchaseOrderStatus.DECLINED || to === PurchaseOrderStatus.CANCELLED
  );
}

/**
 * The step of the buyer's order that a LIVE purchase order stands for. An order is
 * fulfilled by one purchase order per supplier share and moves only as far as the
 * slowest of them (FulfilmentService.syncOrderStatus): issued shares leave it
 * awaiting confirmation, and it is confirmed, packed, out for delivery or delivered
 * once every share is. Declined and cancelled purchase orders stand for nothing —
 * their units are back in routing.
 */
export const ORDER_STEP_OF: Partial<Record<PurchaseOrderStatus, OrderStatus>> =
  {
    [PurchaseOrderStatus.ISSUED]: OrderStatus.ASSIGNED,
    [PurchaseOrderStatus.CONFIRMED]: OrderStatus.CONFIRMED,
    [PurchaseOrderStatus.PACKED]: OrderStatus.PACKED,
    [PurchaseOrderStatus.OUT_FOR_DELIVERY]: OrderStatus.OUT_FOR_DELIVERY,
    [PurchaseOrderStatus.DELIVERED]: OrderStatus.DELIVERED,
  };

/**
 * The note on the BUYER's timeline when its order follows its purchase orders to a
 * step. Propanet's words: a supplier's own note stays on the purchase order, so
 * nothing a supplier types reaches the buyer.
 */
export const BUYER_NOTE_FOR: Partial<Record<OrderStatus, string>> = {
  [OrderStatus.SUBMITTED]: 'Being arranged by Propanet',
  [OrderStatus.ASSIGNED]: 'Accepted by Propanet',
  [OrderStatus.CONFIRMED]: 'Confirmed by Propanet',
  [OrderStatus.PACKED]: 'Packed',
  [OrderStatus.OUT_FOR_DELIVERY]: 'Out for delivery',
  [OrderStatus.DELIVERED]: 'Delivered',
};

/** The purchase-order column stamped when it reaches each status. */
export const PO_STATUS_TIMESTAMP: Partial<Record<PurchaseOrderStatus, string>> =
  {
    [PurchaseOrderStatus.CONFIRMED]: 'confirmedAt',
    [PurchaseOrderStatus.PACKED]: 'packedAt',
    [PurchaseOrderStatus.OUT_FOR_DELIVERY]: 'dispatchedAt',
    [PurchaseOrderStatus.DELIVERED]: 'deliveredAt',
    [PurchaseOrderStatus.DECLINED]: 'declinedAt',
    [PurchaseOrderStatus.CANCELLED]: 'cancelledAt',
  };
