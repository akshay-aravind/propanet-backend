import { Prisma } from '@prisma/client';

/**
 * Price changes Propanet proposed on placed orders (order_price_revisions) — HISTORY.
 *
 * Until 2026-11-14 Propanet could propose a new price for an order in routing, for the
 * buyer to accept or reject. Shop orders are now fixed at the checkout price, so no
 * revision is proposed any more and open ones were withdrawn by migration. The rows
 * stay readable so an order's past agreement is never lost.
 */

export const REVISION_FIELDS = {
  id: true,
  orderId: true,
  status: true,
  reason: true,
  previousSubtotal: true,
  previousTaxTotal: true,
  previousTotal: true,
  subtotal: true,
  taxTotal: true,
  total: true,
  proposedBy: true,
  proposedAt: true,
  decidedAt: true,
  decidedBy: true,
  lines: {
    orderBy: { id: 'asc' },
    select: {
      orderLineId: true,
      quantity: true,
      previousUnitPrice: true,
      previousLineTotal: true,
      previousPriceBreakdown: true,
      unitPrice: true,
      lineTotal: true,
    },
  },
} satisfies Prisma.OrderPriceRevisionSelect;

export type RevisionRow = Prisma.OrderPriceRevisionGetPayload<{
  select: typeof REVISION_FIELDS;
}>;

/**
 * The buyer's view of a past price change: Propanet's reason and prices, before and
 * after. Price changes are no longer proposed (shop orders are fixed at checkout), so
 * this is history only and carries no actions. Listed field by field so nothing new
 * reaches a buyer by accident.
 */
export function toBuyerRevision(revision: RevisionRow) {
  return {
    id: revision.id,
    status: revision.status,
    reason: revision.reason,
    previousSubtotal: revision.previousSubtotal,
    previousTaxTotal: revision.previousTaxTotal,
    previousTotal: revision.previousTotal,
    subtotal: revision.subtotal,
    taxTotal: revision.taxTotal,
    total: revision.total,
    proposedAt: revision.proposedAt,
    decidedAt: revision.decidedAt,
    lines: revision.lines,
  };
}

/** Staff see the whole row. */
export function toPlatformRevision(revision: RevisionRow) {
  return revision;
}
