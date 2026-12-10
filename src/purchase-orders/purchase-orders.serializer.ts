import { Prisma, PurchaseOrderStatus } from '@prisma/client';
import { requestablePurchaseOrderMoves } from './purchase-order-lifecycle';

/**
 * Narrows the moves the lifecycle allows the caller's party to the ones this person
 * may make (a supplier's Staff member without order.fulfil is offered nothing).
 */
export type PurchaseOrderActionFilter = (to: PurchaseOrderStatus) => boolean;

const everyAction: PurchaseOrderActionFilter = () => true;

export const PO_FIELDS = {
  id: true,
  reference: true,
  businessId: true,
  orderId: true,
  status: true,
  currency: true,
  subtotal: true,
  taxRate: true,
  taxTotal: true,
  total: true,
  shippingAddress: true,
  deliveryInstructions: true,
  pickingNote: true,
  carrier: true,
  trackingRef: true,
  issuedBy: true,
  issuedAt: true,
  confirmedAt: true,
  packedAt: true,
  dispatchedAt: true,
  deliveredAt: true,
  declinedAt: true,
  cancelledAt: true,
  closeReason: true,
  competitionId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PurchaseOrderSelect;

export const PO_LINE_FIELDS = {
  id: true,
  orderLineId: true,
  productId: true,
  name: true,
  sku: true,
  unit: true,
  quantity: true,
  unitCost: true,
  lineTotal: true,
} satisfies Prisma.PurchaseOrderLineSelect;

export const PO_EVENT_FIELDS = {
  id: true,
  status: true,
  note: true,
  actorType: true,
  createdAt: true,
} satisfies Prisma.PurchaseOrderEventSelect;

export const PAYABLE_SUMMARY_FIELDS = {
  id: true,
  reference: true,
  status: true,
  amount: true,
  amountPaid: true,
  dueDate: true,
  paidAt: true,
} satisfies Prisma.SupplierPayableSelect;

type PurchaseOrderRow = Prisma.PurchaseOrderGetPayload<{
  select: typeof PO_FIELDS;
}>;
type PurchaseOrderLineRow = Prisma.PurchaseOrderLineGetPayload<{
  select: typeof PO_LINE_FIELDS;
}>;
type PurchaseOrderEventRow = Prisma.PurchaseOrderEventGetPayload<{
  select: typeof PO_EVENT_FIELDS;
}>;
type PayableSummaryRow = Prisma.SupplierPayableGetPayload<{
  select: typeof PAYABLE_SUMMARY_FIELDS;
}>;

export interface PurchaseOrderDetail {
  purchaseOrder: PurchaseOrderRow;
  lines?: PurchaseOrderLineRow[];
  events?: PurchaseOrderEventRow[];
  payable?: PayableSummaryRow | null;
}

/**
 * The supplier's view of a purchase order — the anonymity boundary on this side.
 *
 * The supplier sells to Propanet and delivers where Propanet says. It sees its own
 * costs, the delivery address and instructions it needs, and its own working notes.
 * It does NOT see Propanet's selling price (there is none on this document), the
 * buyer's order or its id, or which Propanet employee issued the order. The buyer is
 * named only as the delivery contact on the address the buyer supplied for delivery.
 */
export function toSupplierPurchaseOrder(
  detail: PurchaseOrderDetail,
  allowed: PurchaseOrderActionFilter = everyAction,
) {
  const po = detail.purchaseOrder;
  const address = po.shippingAddress as { name?: unknown } | null;
  return {
    id: po.id,
    reference: po.reference,
    status: po.status,
    currency: po.currency,
    subtotal: po.subtotal,
    taxRate: po.taxRate,
    taxTotal: po.taxTotal,
    total: po.total,
    // The customer of a purchase order is Propanet.
    customer: 'Propanet',
    deliverTo: typeof address?.name === 'string' ? address.name : null,
    shippingAddress: po.shippingAddress,
    deliveryInstructions: po.deliveryInstructions,
    pickingNote: po.pickingNote,
    carrier: po.carrier,
    trackingRef: po.trackingRef,
    issuedAt: po.issuedAt,
    confirmedAt: po.confirmedAt,
    packedAt: po.packedAt,
    dispatchedAt: po.dispatchedAt,
    deliveredAt: po.deliveredAt,
    declinedAt: po.declinedAt,
    cancelledAt: po.cancelledAt,
    closeReason: po.closeReason,
    // Other suppliers were sent the same goods at the same time; whoever confirms
    // first keeps it. Says nothing about who they are.
    competing: po.competitionId !== null,
    createdAt: po.createdAt,
    updatedAt: po.updatedAt,
    lines: detail.lines?.map((line) => ({
      id: line.id,
      productId: line.productId,
      name: line.name,
      sku: line.sku,
      unit: line.unit,
      quantity: line.quantity,
      unitCost: line.unitCost,
      lineTotal: line.lineTotal,
    })),
    events: detail.events,
    payable: detail.payable ?? undefined,
    availableActions: requestablePurchaseOrderMoves(
      po.status,
      'supplier',
    ).filter(allowed),
  };
}

/** Staff see the whole purchase order, including which order it fulfils. */
export function toPlatformPurchaseOrder(detail: PurchaseOrderDetail) {
  return {
    ...detail.purchaseOrder,
    lines: detail.lines,
    events: detail.events,
    payable: detail.payable ?? undefined,
    availableActions: requestablePurchaseOrderMoves(
      detail.purchaseOrder.status,
      'platform',
    ),
  };
}
