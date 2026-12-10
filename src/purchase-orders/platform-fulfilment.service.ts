import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AllocationStatus,
  OrderStatus,
  Prisma,
  PurchaseOrderStatus,
} from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { countsByParent, referenceSearch } from '../common/list-helpers';
import { marginFigures } from '../common/pricing';
import { canTransition } from '../orders/order-lifecycle';
import { applyOrderTransition, lockOrder } from '../orders/order-transitions';
import { ORDER_FIELDS } from '../orders/orders.serializer';
import { TransitionOrderDto } from '../orders/dto/transition-order.dto';
import {
  BUYER_NOTE_FOR,
  canTransitionPurchaseOrder,
} from './purchase-order-lifecycle';
import { applyPurchaseOrderTransition } from './purchase-order-transitions';
import {
  PAYABLE_SUMMARY_FIELDS,
  PO_EVENT_FIELDS,
  PO_FIELDS,
  PO_LINE_FIELDS,
  toPlatformPurchaseOrder,
} from './purchase-orders.serializer';
import { FulfilmentService } from './fulfilment.service';
import { OrderSourcingService } from './order-sourcing.service';
import {
  ListPlatformPurchaseOrdersQueryDto,
  TransitionPurchaseOrderDto,
} from './dto/purchase-order.dto';

const PAGE_SIZES = { default: 25, max: 100 };

/**
 * Propanet's fulfilment desk: moving orders on the buyer's behalf, and managing the
 * purchase orders that fulfil them. Deciding WHICH suppliers fulfil an order — the
 * sourcing plan, its verification and routing — is OrderSourcingService.
 *
 * The buyer bought from Propanet at Propanet's price; each purchase order carries
 * what Propanet pays one supplier for its share. The two never share a price, so
 * re-sourcing changes Propanet's cost and margin, never the buyer's order.
 *
 * Platform plane throughout. Every path that touches an order and its purchase orders
 * locks the order first (lockOrder), like the supplier and buyer paths do.
 */
@Injectable()
export class PlatformFulfilmentService {
  private readonly logger = new Logger(PlatformFulfilmentService.name);

  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
    private readonly fulfilment: FulfilmentService,
    private readonly sourcing: OrderSourcingService,
  ) {}

  // ── Orders ─────────────────────────────────────────────────────────────

  /** One order as staff work it (OrderSourcingService.orderDetail). */
  async getOrder(orderId: string) {
    return this.sourcing.getOrder(orderId);
  }

  /**
   * Move an order on the buyer's behalf.
   *
   *   CANCELLED — cancels the order and every purchase order not yet delivered
   *               (releasing committed stock), and withdraws any price change in
   *               front of the buyer. A reason is required.
   *   SUBMITTED — returns the order to routing: purchase orders the suppliers have
   *               not confirmed are withdrawn and their shares go back to Propanet to
   *               route again or re-plan; confirmed shares stay with their suppliers.
   *   CONFIRMED / PACKED / OUT_FOR_DELIVERY / DELIVERED — fulfilment steps, made on
   *               every purchase order of the order that can make them; the order
   *               follows once all of them have.
   *   ASSIGNED  — refused: routing issues the purchase orders (OrderSourcingService).
   */
  async transitionOrder(orderId: string, dto: TransitionOrderDto) {
    const { employeeId } = this.context.getRequired();
    const actor = { actorType: 'employee' as const, actorId: employeeId };

    if (dto.status === OrderStatus.ASSIGNED) {
      throw new BadRequestException(
        'Route an order by verifying its sourcing and issuing its purchase orders',
      );
    }

    return this.platformDb.withPlatform(async (tx) => {
      await lockOrder(tx, orderId);
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: ORDER_FIELDS,
      });
      if (!order) throw new NotFoundException('Order not found');

      if (!canTransition(order.status, dto.status, 'platform')) {
        throw new ForbiddenException(
          `An order that is ${order.status} cannot be moved to ${dto.status}.`,
        );
      }

      if (
        dto.status === OrderStatus.CANCELLED ||
        dto.status === OrderStatus.SUBMITTED
      ) {
        if (!dto.reason?.trim()) {
          throw new BadRequestException(
            dto.status === OrderStatus.CANCELLED
              ? 'A cancellation reason is required'
              : 'A reason is required to return an order to routing',
          );
        }
        const cancelling = dto.status === OrderStatus.CANCELLED;
        await this.fulfilment.cancelOpenPurchaseOrders(tx, {
          orderId,
          ...actor,
          supplierNote: cancelling
            ? 'The order was cancelled'
            : 'Withdrawn by Propanet',
          scope: cancelling ? 'open' : 'issued',
        });
        await applyOrderTransition(tx, {
          order,
          to: dto.status,
          ...actor,
          note:
            dto.note ?? (cancelling ? dto.reason : BUYER_NOTE_FOR.SUBMITTED),
          reason: dto.reason,
        });
        await this.audit.record(tx, {
          ...actor,
          businessId: order.buyerBusinessId,
          action: `order.${dto.status.toLowerCase()}`,
          resource: 'order',
          resourceId: orderId,
          before: { status: order.status },
          after: { status: dto.status, reason: dto.reason },
        });
        return this.sourcing.orderDetail(tx, orderId);
      }

      // A fulfilment step: it happens on the purchase orders, and the order follows.
      const step = dto.status as PurchaseOrderStatus;
      const movable = await tx.purchaseOrder.findMany({
        where: { orderId },
        orderBy: { id: 'asc' },
        select: PO_FIELDS,
      });
      const ready = movable.filter((po) =>
        canTransitionPurchaseOrder(po.status, step, 'platform'),
      );
      if (ready.length === 0) {
        throw new ConflictException(
          'No purchase order of this order can make that move.',
        );
      }
      // In a race (tied suppliers sent the same share), confirming one cancels the
      // rest: confirm the supplier the share was planned with, and skip whatever the
      // race has already closed.
      const planned = new Set(
        (
          await tx.orderLineAllocation.findMany({
            where: { orderId, status: { not: AllocationStatus.SUPERSEDED } },
            select: {
              purchaseOrderLine: { select: { purchaseOrderId: true } },
            },
          })
        )
          .map((share) => share.purchaseOrderLine?.purchaseOrderId)
          .filter((id): id is string => Boolean(id)),
      );
      ready.sort(
        (a, b) => Number(planned.has(b.id)) - Number(planned.has(a.id)),
      );
      for (const candidate of ready) {
        const po = await tx.purchaseOrder.findUniqueOrThrow({
          where: { id: candidate.id },
          select: PO_FIELDS,
        });
        if (!canTransitionPurchaseOrder(po.status, step, 'platform')) continue;
        await this.movePurchaseOrder(tx, po, step, {
          ...actor,
          note: dto.note,
        });
      }
      return this.sourcing.orderDetail(tx, orderId);
    });
  }

  // ── Purchase orders ────────────────────────────────────────────────────────

  async listPurchaseOrders(query: ListPlatformPurchaseOrdersQueryDto) {
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);
    const where: Prisma.PurchaseOrderWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.businessId ? { businessId: query.businessId } : {}),
      ...(query.orderId ? { orderId: query.orderId } : {}),
      ...(query.search ? referenceSearch(query.search, 'PO', 'reference') : {}),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.purchaseOrder.count({ where, take: COUNT_CAP }),
        tx.purchaseOrder.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            ...PO_FIELDS,
            business: { select: { id: true, name: true } },
            order: { select: { reference: true, status: true } },
          },
        }),
      ]);
      const lineCount = countsByParent(
        await tx.purchaseOrderLine.groupBy({
          by: ['purchaseOrderId'],
          where: { purchaseOrderId: { in: rows.map((row) => row.id) } },
          _count: { _all: true },
        }),
        'purchaseOrderId',
      );
      return pageResult(
        rows.map((po) => ({ ...po, lineCount: lineCount(po.id) })),
        { total, page, limit },
      );
    });
  }

  async getPurchaseOrder(id: string) {
    return this.platformDb.withPlatform(async (tx) => {
      const row = await tx.purchaseOrder.findUnique({
        where: { id },
        select: {
          ...PO_FIELDS,
          business: { select: { id: true, name: true } },
          order: {
            select: {
              id: true,
              reference: true,
              status: true,
              subtotal: true,
              buyerBusiness: { select: { id: true, name: true } },
            },
          },
          lines: { select: PO_LINE_FIELDS, orderBy: { id: 'asc' } },
          events: { select: PO_EVENT_FIELDS, orderBy: { createdAt: 'asc' } },
          payable: { select: PAYABLE_SUMMARY_FIELDS },
        },
      });
      if (!row) throw new NotFoundException('Purchase order not found');
      const { lines, events, payable, business, order, ...purchaseOrder } = row;
      return {
        ...toPlatformPurchaseOrder({ purchaseOrder, lines, events, payable }),
        supplier: business,
        order,
        margin: marginFigures(order.subtotal, purchaseOrder.subtotal),
      };
    });
  }

  /** Move a purchase order as Propanet (a supplier phoned it in, say). */
  async transitionPurchaseOrder(id: string, dto: TransitionPurchaseOrderDto) {
    const { employeeId } = this.context.getRequired();

    if (dto.status === PurchaseOrderStatus.CANCELLED) {
      throw new BadRequestException(
        'Cancel the order, or re-route it — a purchase order is cancelled as a consequence of one of those.',
      );
    }

    return this.platformDb.withPlatform(async (tx) => {
      const found = await tx.purchaseOrder.findUnique({
        where: { id },
        select: { orderId: true },
      });
      if (!found) throw new NotFoundException('Purchase order not found');
      await lockOrder(tx, found.orderId);
      const po = await tx.purchaseOrder.findUniqueOrThrow({
        where: { id },
        select: PO_FIELDS,
      });
      await this.movePurchaseOrder(tx, po, dto.status, {
        actorType: 'employee',
        actorId: employeeId,
        note: dto.note,
      });
      return this.getPurchaseOrderIn(tx, id);
    });
  }

  private async movePurchaseOrder(
    tx: Prisma.TransactionClient,
    po: Prisma.PurchaseOrderGetPayload<{ select: typeof PO_FIELDS }>,
    to: PurchaseOrderStatus,
    input: { actorType: 'employee'; actorId: string; note?: string },
  ) {
    if (!canTransitionPurchaseOrder(po.status, to, 'platform')) {
      throw new ForbiddenException(
        `A purchase order that is ${po.status} cannot be moved to ${to} by Propanet.`,
      );
    }
    const { updated, touchedCatalogProductIds } =
      await applyPurchaseOrderTransition(tx, {
        po,
        to,
        actorType: input.actorType,
        actorId: input.actorId,
        note: input.note ?? 'Updated by Propanet',
      });
    await this.audit.record(tx, {
      actorType: input.actorType,
      actorId: input.actorId,
      businessId: po.businessId,
      action: `purchase_order.${to.toLowerCase()}`,
      resource: 'purchase_order',
      resourceId: po.id,
      before: { status: po.status },
      after: { status: updated.status },
    });
    await this.fulfilment.afterPurchaseOrderMove(tx, {
      before: po,
      to,
      touchedCatalogProductIds,
      actorType: input.actorType,
      actorId: input.actorId,
    });
    return updated;
  }

  private async getPurchaseOrderIn(tx: Prisma.TransactionClient, id: string) {
    const row = await tx.purchaseOrder.findUniqueOrThrow({
      where: { id },
      select: {
        ...PO_FIELDS,
        lines: { select: PO_LINE_FIELDS, orderBy: { id: 'asc' } },
        events: { select: PO_EVENT_FIELDS, orderBy: { createdAt: 'asc' } },
        payable: { select: PAYABLE_SUMMARY_FIELDS },
      },
    });
    const { lines, events, payable, ...purchaseOrder } = row;
    return toPlatformPurchaseOrder({ purchaseOrder, lines, events, payable });
  }
}
