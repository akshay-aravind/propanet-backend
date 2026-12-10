import { ConflictException } from '@nestjs/common';
import { ActorType, OrderStatus, Prisma } from '@prisma/client';
import { STATUS_TIMESTAMP } from './order-lifecycle';
import { ORDER_FIELDS } from './orders.serializer';

export interface OrderRef {
  id: string;
  status: OrderStatus;
  buyerBusinessId: string;
}

/**
 * Move a buyer's order to a new status: compare-and-set on the status the caller
 * read, stamp the status timestamp, and append to the order's timeline.
 *
 * Shared by every path that moves an order — the buyer cancelling, Propanet routing
 * it, and Propanet carrying a purchase order's progress across — so none of them can
 * drift in what they record. Stock is not here: stock belongs to a supplier and moves
 * with its purchase order (purchase-orders/purchase-order-transitions.ts).
 *
 * The transaction must be one that may write this order: the buyer's own scope, the
 * platform plane, or a systemStep().
 */
export async function applyOrderTransition(
  tx: Prisma.TransactionClient,
  input: {
    order: OrderRef;
    to: OrderStatus;
    actorType: ActorType;
    actorId: string;
    /** Appended to the timeline the buyer reads. Propanet's words, never a supplier's. */
    note?: string | null;
    /** Recorded as the cancellation reason when cancelling. */
    reason?: string;
  },
) {
  const { order, to } = input;
  const timestampColumn = STATUS_TIMESTAMP[to];

  // Two requests moving the same order at once both pass their checks against the
  // same stale read; the second one's UPDATE waits on the row lock, then matches
  // nothing because the status has moved.
  const { count } = await tx.order.updateMany({
    where: { id: order.id, status: order.status },
    data: {
      status: to,
      ...(timestampColumn ? { [timestampColumn]: new Date() } : {}),
      ...(to === OrderStatus.CANCELLED && input.reason
        ? { cancellationReason: input.reason }
        : {}),
    },
  });
  if (count !== 1) {
    throw new ConflictException(
      'This order was just updated by someone else. Refresh and try again.',
    );
  }

  await tx.orderEvent.create({
    data: {
      orderId: order.id,
      buyerBusinessId: order.buyerBusinessId,
      status: to,
      note: input.note ?? null,
      actorType: input.actorType,
      actorId: input.actorId,
    },
  });

  return tx.order.findUniqueOrThrow({
    where: { id: order.id },
    select: ORDER_FIELDS,
  });
}

/**
 * Lock an order row for the rest of the transaction.
 *
 * Every path that touches both an order and its purchase order takes the ORDER first,
 * then the purchase order — the buyer cancelling, a supplier confirming, Propanet
 * routing. One fixed order means two of them meeting on the same order wait for each
 * other instead of deadlocking.
 */
export async function lockOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE`;
}
