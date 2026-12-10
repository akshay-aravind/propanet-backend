import { ConflictException } from '@nestjs/common';
import { ActorType, Prisma, PurchaseOrderStatus } from '@prisma/client';
import { nextReference } from '../common/references';
import { lineTotal, totalsFor } from '../common/money';
import {
  PO_STATUS_TIMESTAMP,
  commitsStock,
  needsReason,
  releasesStock,
} from './purchase-order-lifecycle';
import { PO_FIELDS } from './purchase-orders.serializer';

export interface PurchaseOrderRef {
  id: string;
  status: PurchaseOrderStatus;
  businessId: string;
  orderId: string;
  /** The race it is part of, when several tied suppliers were sent it. */
  competitionId?: string | null;
}

/**
 * Move a purchase order: compare-and-set on the status the caller read, stamp the
 * timestamp, commit or release the supplier's stock, and append to its timeline.
 *
 * Runs in whichever transaction may write this purchase order — the supplier's own
 * scope (its purchase orders and its own products are both its rows) or the platform
 * plane. The buyer's side of the move is the caller's to carry across
 * (FulfilmentService), because it needs Propanet's scope.
 *
 * Returns the catalogue products whose availability the stock move changed, for the
 * caller to refresh on the platform plane.
 */
export async function applyPurchaseOrderTransition(
  tx: Prisma.TransactionClient,
  input: {
    po: PurchaseOrderRef;
    to: PurchaseOrderStatus;
    actorType: ActorType;
    actorId: string;
    note?: string | null;
    reason?: string;
  },
) {
  const { po, to } = input;
  const timestampColumn = PO_STATUS_TIMESTAMP[to];

  const { count } = await tx.purchaseOrder.updateMany({
    where: { id: po.id, status: po.status },
    data: {
      status: to,
      ...(timestampColumn ? { [timestampColumn]: new Date() } : {}),
      ...(needsReason(to) && input.reason ? { closeReason: input.reason } : {}),
    },
  });
  if (count !== 1) {
    throw new ConflictException(
      'This purchase order was just updated by someone else. Refresh and try again.',
    );
  }

  let touchedCatalogProductIds: string[] = [];
  if (commitsStock(to)) {
    touchedCatalogProductIds = await adjustStock(tx, po, 'decrement');
  } else if (releasesStock(po.status, to)) {
    touchedCatalogProductIds = await adjustStock(tx, po, 'increment');
  }

  await tx.purchaseOrderEvent.create({
    data: {
      purchaseOrderId: po.id,
      businessId: po.businessId,
      status: to,
      note: input.note ?? input.reason ?? null,
      actorType: input.actorType,
      actorId: input.actorId,
    },
  });

  const updated = await tx.purchaseOrder.findUniqueOrThrow({
    where: { id: po.id },
    select: PO_FIELDS,
  });
  return { updated, touchedCatalogProductIds };
}

/**
 * Commit or release the supplier's stock for every line of a purchase order.
 *
 * Only the purchase order's own supplier's offers move — the `businessId` filter
 * says so even on the platform plane, where RLS would admit any product. A decrement
 * is conditional on enough stock being there, so two purchase orders confirmed
 * against the last few units cannot drive stock negative (the CHECK constraint on
 * products.stock is the backstop). Rows are locked in product-id order, so purchase
 * orders sharing offers cannot deadlock each other.
 */
async function adjustStock(
  tx: Prisma.TransactionClient,
  po: PurchaseOrderRef,
  direction: 'increment' | 'decrement',
): Promise<string[]> {
  const lines = await tx.purchaseOrderLine.findMany({
    where: { purchaseOrderId: po.id, productId: { not: null } },
    select: { productId: true, quantity: true, name: true },
    orderBy: { productId: 'asc' },
  });

  for (const line of lines) {
    const product = { id: line.productId!, businessId: po.businessId };

    if (direction === 'increment') {
      // updateMany: an offer deleted since the order was placed simply matches
      // nothing rather than failing a legitimate cancellation.
      await tx.product.updateMany({
        where: product,
        data: { stock: { increment: line.quantity } },
      });
      continue;
    }

    const { count } = await tx.product.updateMany({
      where: { ...product, stock: { gte: line.quantity } },
      data: { stock: { decrement: line.quantity } },
    });
    if (count === 0) {
      const stillExists = await tx.product.findFirst({
        where: product,
        select: { id: true },
      });
      // A deleted offer has nothing to commit; a present one is short.
      if (stillExists) {
        throw new ConflictException(
          `Not enough stock of "${line.name}" to confirm this purchase order.`,
        );
      }
    }
  }

  if (lines.length === 0) return [];
  const touched = await tx.product.findMany({
    where: {
      id: { in: lines.map((l) => l.productId!) },
      businessId: po.businessId,
      catalogProductId: { not: null },
    },
    select: { catalogProductId: true },
  });
  return touched.map((p) => p.catalogProductId!);
}

/** One line of a purchase order, at the supplier's cost. */
export interface NewPurchaseOrderLine {
  orderLineId: string;
  productId: string | null;
  name: string;
  sku: string;
  unit: string;
  quantity: number;
  unitCost: number;
}

/**
 * Issue a purchase order to the supplier that will fulfil a buyer's order.
 *
 * Costs are snapshot here, from the supplier's offer or quotation at this moment: a
 * supplier repricing its offer tomorrow never changes a purchase order issued today,
 * and nothing about the buyer's price is written anywhere on this document.
 *
 * Platform plane only (tenants cannot insert purchase orders). The caller moves the
 * buyer's order and writes the audit rows.
 */
export async function issuePurchaseOrder(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string;
    supplierBusinessId: string;
    lines: NewPurchaseOrderLine[];
    taxRate: number;
    shippingAddress: Prisma.InputJsonValue | null;
    deliveryInstructions: string | null;
    issuedBy: string;
    actorType: ActorType;
    note?: string;
    /** Several tied suppliers are being sent the same share: the race id. */
    competitionId?: string;
  },
) {
  const reference = await nextReference(tx, 'purchaseOrder');
  const lines = input.lines.map((line) => ({
    ...line,
    lineTotal: lineTotal({ quantity: line.quantity, unitPrice: line.unitCost }),
  }));
  const totals = totalsFor(
    lines.map((line) => ({
      quantity: line.quantity,
      unitPrice: line.unitCost,
    })),
    input.taxRate,
  );

  const po = await tx.purchaseOrder.create({
    data: {
      reference,
      businessId: input.supplierBusinessId,
      orderId: input.orderId,
      status: PurchaseOrderStatus.ISSUED,
      subtotal: totals.subtotal,
      taxRate: input.taxRate,
      taxTotal: totals.taxTotal,
      total: totals.total,
      shippingAddress: input.shippingAddress ?? Prisma.JsonNull,
      deliveryInstructions: input.deliveryInstructions,
      issuedBy: input.issuedBy,
      competitionId: input.competitionId ?? null,
      events: {
        create: {
          businessId: input.supplierBusinessId,
          status: PurchaseOrderStatus.ISSUED,
          note: input.note ?? 'Issued by Propanet',
          actorType: input.actorType,
          actorId: input.issuedBy,
        },
      },
    },
    select: PO_FIELDS,
  });

  // One at a time, so the created lines come back in the order they were given:
  // the caller links each to the sourcing share it fulfils by position. A nested
  // create does not promise the order of what it returns.
  const createdLines: { id: string; orderLineId: string }[] = [];
  for (const line of lines) {
    createdLines.push(
      await tx.purchaseOrderLine.create({
        data: {
          purchaseOrderId: po.id,
          businessId: input.supplierBusinessId,
          ...line,
        },
        select: { id: true, orderLineId: true },
      }),
    );
  }
  return { ...po, lines: createdLines };
}

/**
 * Raise Propanet's payable for a delivered purchase order: what Propanet owes the
 * supplier, for the purchase order's total. Idempotent — the payable is unique per
 * purchase order, and a second call returns the first.
 *
 * Payment terms are a business decision not made yet, so no due date is invented;
 * staff set one when the supplier's invoice arrives.
 */
export async function raisePayable(
  tx: Prisma.TransactionClient,
  po: { id: string; businessId: string; total: number; currency: string },
) {
  const existing = await tx.supplierPayable.findUnique({
    where: { purchaseOrderId: po.id },
    select: { id: true, reference: true },
  });
  if (existing) return existing;

  const reference = await nextReference(tx, 'payable');
  return tx.supplierPayable.create({
    data: {
      reference,
      businessId: po.businessId,
      purchaseOrderId: po.id,
      currency: po.currency,
      amount: po.total,
    },
    select: { id: true, reference: true },
  });
}
