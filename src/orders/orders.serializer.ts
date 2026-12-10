import { OrderStatus, Prisma } from '@prisma/client';
import { OrderActor, allowedTransitions } from './order-lifecycle';
import { RevisionRow, toBuyerRevision } from './price-revisions';

/**
 * Narrows the moves the lifecycle allows the caller's PARTY down to the ones this
 * PERSON holds the permission for. The lifecycle says a buyer may cancel; this is what
 * keeps a buyer's read-only member from being offered a Cancel button that can only
 * 403. Omitted → no narrowing (the platform view).
 */
export type ActionFilter = (to: OrderStatus) => boolean;

const everyAction: ActionFilter = () => true;

/**
 * Columns read for any order response. A buyer's order carries nothing about any
 * supplier — there is no supplier column on the table — but it still holds links
 * the buyer has no use for (the legacy supplier-quotation id), so responses go
 * through the serializers below rather than straight from here.
 */
export const ORDER_FIELDS = {
  id: true,
  reference: true,
  buyerBusinessId: true,
  rfqId: true,
  quotationId: true,
  buyerQuoteId: true,
  status: true,
  paymentStatus: true,
  currency: true,
  subtotal: true,
  taxRate: true,
  taxTotal: true,
  total: true,
  shippingAddress: true,
  deliveryInstructions: true,
  expectedDeliveryAt: true,
  placedAt: true,
  assignedAt: true,
  confirmedAt: true,
  deliveredAt: true,
  cancelledAt: true,
  cancellationReason: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.OrderSelect;

export const ORDER_LINE_FIELDS = {
  id: true,
  catalogProductId: true,
  name: true,
  sku: true,
  unit: true,
  unitPrice: true,
  quantity: true,
  lineTotal: true,
  priceBreakdown: true,
} satisfies Prisma.OrderLineSelect;

export const ORDER_EVENT_FIELDS = {
  id: true,
  status: true,
  note: true,
  actorType: true,
  createdAt: true,
} satisfies Prisma.OrderEventSelect;

type OrderRow = Prisma.OrderGetPayload<{ select: typeof ORDER_FIELDS }>;
type OrderLineRow = Prisma.OrderLineGetPayload<{
  select: typeof ORDER_LINE_FIELDS;
}>;
type OrderEventRow = Prisma.OrderEventGetPayload<{
  select: typeof ORDER_EVENT_FIELDS;
}>;

export interface OrderDetail {
  order: OrderRow;
  lines?: OrderLineRow[];
  events?: OrderEventRow[];
  /** Past price changes, newest first (buyer detail only; no longer proposed). */
  priceRevisions?: RevisionRow[];
}

/**
 * A code Propanet issued: its catalogue product (PN-), its quote (QT-), or the
 * buyer's own request (RFQ-) or order (ORD-).
 */
const PROPANET_CODE = /^(PN|QT|RFQ|ORD)-\d+$/;

/**
 * The code a buyer may see on a line: Propanet's own, or none.
 *
 * A line placed before Propanet became the merchant of record could carry the
 * supplier's own product code. A snapshot migration replaced the ones it could map
 * to a catalogue product; this keeps any other from reaching a buyer, whatever the
 * row holds.
 */
export function buyerLineCode(sku: string): string | null {
  return PROPANET_CODE.test(sku) ? sku : null;
}

/**
 * A line as the buyer sees it: Propanet's product, code and ONE price per unit. A
 * line supplied at more than one price is shown blended (`blended: true`); the parts
 * it was blended from stay on the row for Propanet and are not sent.
 */
function toBuyerLine(line: OrderLineRow) {
  const { catalogProductId, sku, priceBreakdown, ...rest } = line;
  return {
    ...rest,
    sku: buyerLineCode(sku),
    productId: catalogProductId,
    blended: Array.isArray(priceBreakdown) && priceBreakdown.length > 1,
  };
}

/**
 * The buyer's view of an order — the anonymity boundary for the order domain.
 *
 * The buyer bought from Propanet. Nothing here names or identifies a supplier: the
 * order has no supplier column, its lines are Propanet's products at Propanet's
 * price, and its timeline is written by the buyer and by Propanet (a supplier's own
 * notes stay on its purchase order). The legacy `quotationId` — a supplier's
 * quotation an old order was raised from directly — is dropped: it is a supplier
 * document the buyer cannot read. `quoteId` is Propanet's quote, which it can.
 *
 * Fields are listed rather than spread so that a column added to ORDER_FIELDS does
 * not reach buyers until someone decides it should.
 */
export function toBuyerOrder(
  detail: OrderDetail,
  allowed: ActionFilter = everyAction,
) {
  const { order } = detail;
  return {
    id: order.id,
    reference: order.reference,
    buyerBusinessId: order.buyerBusinessId,
    rfqId: order.rfqId,
    quoteId: order.buyerQuoteId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    currency: order.currency,
    subtotal: order.subtotal,
    taxRate: order.taxRate,
    taxTotal: order.taxTotal,
    total: order.total,
    shippingAddress: order.shippingAddress,
    deliveryInstructions: order.deliveryInstructions,
    expectedDeliveryAt: order.expectedDeliveryAt,
    placedAt: order.placedAt,
    assignedAt: order.assignedAt,
    confirmedAt: order.confirmedAt,
    deliveredAt: order.deliveredAt,
    cancelledAt: order.cancelledAt,
    cancellationReason: order.cancellationReason,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    // The buyer always deals with Propanet, never with a named counterparty.
    seller: 'Propanet',
    lines: detail.lines?.map(toBuyerLine),
    events: detail.events,
    priceRevisions: detail.priceRevisions?.map(toBuyerRevision),
    availableActions: allowedTransitions(order.status, 'buyer').filter(allowed),
  };
}

/** Staff see everything on the order itself; supplier detail comes separately. */
export function toPlatformOrder(detail: OrderDetail) {
  return {
    ...detail.order,
    lines: detail.lines,
    events: detail.events,
    availableActions: allowedTransitions(detail.order.status, 'platform'),
  };
}

/** Pick the right serializer for the party that asked. */
export function serializeForActor(
  detail: OrderDetail,
  actor: OrderActor,
  allowed: ActionFilter = everyAction,
) {
  return actor === 'buyer'
    ? toBuyerOrder(detail, allowed)
    : toPlatformOrder(detail);
}
