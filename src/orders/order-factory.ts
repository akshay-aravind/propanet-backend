import { OrderStatus, Prisma } from '@prisma/client';
import { AuditService } from '../common/audit/audit.service';
import { nextReference } from '../common/references';
import { PriceTier } from '../sourcing/allocation';
import { blendedLine, lineTotal, totalsOfLines } from '../common/money';
import { ORDER_FIELDS, ORDER_LINE_FIELDS } from './orders.serializer';

/** One line of a new order, at the price the buyer agreed to. */
export interface NewOrderLine {
  catalogProductId: string | null;
  name: string;
  sku: string;
  unit: string;
  unitPrice: number;
  quantity: number;
  /**
   * The parts a quantity was priced in, when it spanned several prices (checkout).
   * The line's total is then the sum of the rounded parts and its unit price the
   * effective average; `unitPrice` above is ignored.
   */
  priceBreakdown?: PriceTier[];
}

/**
 * The ONE way a buyer's order comes into existence — from the basket at checkout, or
 * from a quote the buyer accepted. Both paths used to write orders, lines and events
 * separately, and only checkout audited the order it created.
 *
 * Everything the buyer agreed to is SNAPSHOT onto the order: Propanet's product name
 * and code, the unit, the unit price, the tax rate. A later reprice, rename or
 * re-sourcing never rewrites an order already placed; the database refuses a tenant
 * UPDATE on order lines outright.
 *
 * Runs in the buyer's own transaction: the order is the buyer's document.
 */
export async function createBuyerOrder(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  input: {
    buyerBusinessId: string;
    userId: string;
    lines: NewOrderLine[];
    taxRate: number;
    shippingAddress: Prisma.InputJsonValue;
    deliveryInstructions?: string | null;
    expectedDeliveryAt?: string;
    rfqId?: string;
    buyerQuoteId?: string;
    /** The first entry on the buyer's timeline. */
    placedNote: string;
    /**
     * Totals agreed elsewhere (a quote's), used as given rather than recomputed so
     * the order matches the quote to the fils. Omitted at checkout.
     */
    agreedTotals?: { subtotal: number; taxTotal: number; total: number };
  },
) {
  const reference = await nextReference(tx, 'order');

  const lines = input.lines.map(({ priceBreakdown, ...line }) => {
    if (priceBreakdown && priceBreakdown.length > 1) {
      const priced = blendedLine(priceBreakdown);
      return {
        ...line,
        unitPrice: priced.unitPrice,
        lineTotal: priced.lineTotal,
        priceBreakdown: priceBreakdown.map((tier) => ({ ...tier })),
      };
    }
    return { ...line, lineTotal: lineTotal(line), priceBreakdown: undefined };
  });
  const totals =
    input.agreedTotals ??
    totalsOfLines(
      lines.map((line) => line.lineTotal),
      input.taxRate,
    );

  const order = await tx.order.create({
    data: {
      reference,
      buyerBusinessId: input.buyerBusinessId,
      createdByUserId: input.userId,
      rfqId: input.rfqId,
      buyerQuoteId: input.buyerQuoteId,
      status: OrderStatus.SUBMITTED,
      placedAt: new Date(),
      shippingAddress: input.shippingAddress,
      deliveryInstructions: input.deliveryInstructions ?? null,
      expectedDeliveryAt: input.expectedDeliveryAt
        ? new Date(input.expectedDeliveryAt)
        : undefined,
      subtotal: totals.subtotal,
      taxRate: input.taxRate,
      taxTotal: totals.taxTotal,
      total: totals.total,
    },
    select: ORDER_FIELDS,
  });

  // One at a time, so the created lines come back in the order they were given: a
  // quote's line N becomes the order's line N, which its purchase order's line N
  // fulfils. A nested create does not promise the order of what it returns.
  const orderLines: Prisma.OrderLineGetPayload<{
    select: typeof ORDER_LINE_FIELDS;
  }>[] = [];
  for (const line of lines) {
    orderLines.push(
      await tx.orderLine.create({
        data: {
          orderId: order.id,
          buyerBusinessId: input.buyerBusinessId,
          ...line,
          priceBreakdown: line.priceBreakdown ?? Prisma.DbNull,
        },
        select: ORDER_LINE_FIELDS,
      }),
    );
  }

  await tx.orderEvent.create({
    data: {
      orderId: order.id,
      buyerBusinessId: input.buyerBusinessId,
      status: OrderStatus.SUBMITTED,
      note: input.placedNote,
      actorType: 'user',
      actorId: input.userId,
    },
  });

  await audit.logTenantAction(tx, {
    action: 'order.create',
    resource: 'order',
    resourceId: order.id,
    after: {
      reference: order.reference,
      total: order.total,
      ...(input.buyerQuoteId ? { quoteId: input.buyerQuoteId } : {}),
    },
  });

  return { ...order, lines: orderLines };
}
