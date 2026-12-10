import { OrderStatus } from '@prisma/client';

/**
 * Who is driving a transition on a BUYER's order: the buyer, or Propanet. A supplier
 * never moves the buyer's order — it moves its own purchase order, and Propanet
 * carries the effect across (see purchase-orders/purchase-order-lifecycle.ts). Which
 * party the caller is, is derived from the order itself or from the plane they
 * authenticated on, never from anything the client sends.
 */
export type OrderActor = 'buyer' | 'platform';

/**
 * The order state machine, as data.
 *
 * Two rules are encoded together, deliberately:
 *   - which status may follow which (an order cannot jump from SUBMITTED to PACKED);
 *   - which party may make that move (only Propanet routes; only Propanet moves
 *     fulfilment, following the supplier's purchase order).
 *
 * Anything absent from this table is forbidden. DELIVERED and CANCELLED are terminal:
 * they have no entry, so nothing can move an order out of them. DRAFT exists in the
 * enum from an early design and is unreachable — orders are born SUBMITTED.
 */
const TRANSITIONS: Partial<
  Record<OrderStatus, Partial<Record<OrderStatus, readonly OrderActor[]>>>
> = {
  [OrderStatus.SUBMITTED]: {
    // Routing is Propanet's call — the merchant of record deciding who fulfils. It
    // happens through the assign action (it needs a supplier), never a bare status.
    [OrderStatus.ASSIGNED]: ['platform'],
    [OrderStatus.CANCELLED]: ['buyer', 'platform'],
  },
  [OrderStatus.ASSIGNED]: {
    // The supplier confirmed its purchase order; Propanet confirms the order.
    [OrderStatus.CONFIRMED]: ['platform'],
    // The supplier declined, or Propanet pulled the order back to route it again.
    [OrderStatus.SUBMITTED]: ['platform'],
    [OrderStatus.CANCELLED]: ['buyer', 'platform'],
  },
  [OrderStatus.CONFIRMED]: {
    [OrderStatus.PACKED]: ['platform'],
    // The buyer can no longer cancel unilaterally: a supplier has committed stock
    // against this order. Cancelling now is a support conversation, so staff do it.
    [OrderStatus.CANCELLED]: ['platform'],
  },
  [OrderStatus.PACKED]: {
    [OrderStatus.OUT_FOR_DELIVERY]: ['platform'],
    [OrderStatus.CANCELLED]: ['platform'],
  },
  [OrderStatus.OUT_FOR_DELIVERY]: {
    [OrderStatus.DELIVERED]: ['platform'],
    [OrderStatus.CANCELLED]: ['platform'],
  },
};

export function canTransition(
  from: OrderStatus,
  to: OrderStatus,
  actor: OrderActor,
): boolean {
  return TRANSITIONS[from]?.[to]?.includes(actor) ?? false;
}

/** The moves this actor could make from here — drives the buttons a client renders. */
export function allowedTransitions(
  from: OrderStatus,
  actor: OrderActor,
): OrderStatus[] {
  const next = TRANSITIONS[from];
  if (!next) return [];
  return (Object.keys(next) as OrderStatus[]).filter((to) =>
    next[to]?.includes(actor),
  );
}

/** A terminal order is finished: no further transition exists from it, for anyone. */
export function isTerminal(status: OrderStatus): boolean {
  return TRANSITIONS[status] === undefined;
}

/**
 * The tenant permission a buyer needs to request a move to `to`. The lifecycle table
 * decides WHICH PARTY may make a move; this decides which of that party's PEOPLE may.
 * The only move a buyer makes on its order is cancelling it.
 */
export function permissionForTransition(to: OrderStatus): string {
  switch (to) {
    case OrderStatus.CANCELLED:
      return 'order.cancel';
    case OrderStatus.SUBMITTED:
      return 'order.create';
    default:
      return 'order.fulfil';
  }
}

/** Timestamp column to stamp when an order reaches a given status, if any. */
export const STATUS_TIMESTAMP: Partial<Record<OrderStatus, string>> = {
  [OrderStatus.SUBMITTED]: 'placedAt',
  [OrderStatus.ASSIGNED]: 'assignedAt',
  [OrderStatus.CONFIRMED]: 'confirmedAt',
  [OrderStatus.DELIVERED]: 'deliveredAt',
  [OrderStatus.CANCELLED]: 'cancelledAt',
};
