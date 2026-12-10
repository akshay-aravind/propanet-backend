import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, Prisma } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import {
  PlatformDbService,
  SYSTEM_ACTOR_ID,
} from '../tenant/platform-db.service';
import { requireCapability } from '../tenant/capabilities';
import { AuditService } from '../common/audit/audit.service';
import { AuthzService } from '../authz/authz.service';
import { can } from '../authz/can';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { countsByParent, referenceSearch } from '../common/list-helpers';
import { buyerUnitPrices, planBuyerOrder } from '../catalog/buyer-pricing';
import { round2, totalsOfLines } from '../common/money';
import { recordCheckoutPlan } from '../sourcing/order-sourcing';
import { FulfilmentService } from '../purchase-orders/fulfilment.service';
import { canTransition, permissionForTransition } from './order-lifecycle';
import { applyOrderTransition } from './order-transitions';
import { REVISION_FIELDS } from './price-revisions';
import { NewOrderLine, createBuyerOrder } from './order-factory';
import {
  ActionFilter,
  ORDER_EVENT_FIELDS,
  ORDER_FIELDS,
  ORDER_LINE_FIELDS,
  toBuyerOrder,
} from './orders.serializer';
import { CheckoutDto } from './dto/checkout.dto';
import { ListOrdersQueryDto } from './dto/list-orders.dto';
import { TransitionOrderDto } from './dto/transition-order.dto';
import { profileShippingAddress } from './shipping-address';
import { buyerCatalogScope } from '../catalog/buyer-scope';

const PAGE_SIZES = { default: 20, max: 100 };

/**
 * The buyer's orders with Propanet.
 *
 * Propanet is the merchant of record: an order is the buyer's document with
 * Propanet, priced at Propanet's price, and it names no supplier. Which supplier
 * fulfils it lives on the purchase order Propanet issues when it routes the order,
 * and the buyer's view of progress is carried across from that purchase order by
 * Propanet (purchase-orders/fulfilment.service.ts).
 */
@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly platformDb: PlatformDbService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly authz: AuthzService,
    private readonly fulfilment: FulfilmentService,
  ) {}

  // ── Checkout ───────────────────────────────────────────────────────────────

  /**
   * Turn the buyer's basket into an order, at Propanet's prices.
   *
   * One transaction: either the order is created and the basket is cleared, or
   * nothing is.
   *
   * The basket becomes ONE order, however many suppliers will fill it. Each line's
   * quantity is allocated across the cheapest offers first and priced share by share
   * at Propanet's stored price for each offer (catalog/buyer-pricing.ts) — the same
   * rules the basket showed, re-run on the database as it is now. Nothing the client
   * sends is a price. The allocation is computed as Propanet, in a systemStep, and
   * written only to Propanet's own sourcing plan (order_line_allocations); the buyer
   * gets its prices and the breakdown, never a supplier.
   *
   * Stock is not taken here. The plan is checked against the offers' stock now; the
   * supplier commits real stock when it confirms its purchase order, which refuses
   * to take more than is there (purchase-order-transitions.ts).
   */
  async checkout(dto: CheckoutDto) {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'buy');
    const { businessId, userId } = ctx;
    const allowed = await this.actionFilter();

    return this.tenantDb.withTenant(async (tx) => {
      // Lock the basket rows first. Two checkouts of the same basket (a double
      // click, two tabs, two colleagues) would otherwise both read it, both create
      // orders, and both clear it. The second waits here, then finds it empty.
      await tx.$queryRaw`
        SELECT id FROM "cart_items" WHERE "business_id" = ${businessId} FOR UPDATE
      `;

      const cartRows = await tx.cartItem.findMany({
        where: { businessId },
        select: { catalogProductId: true, quantity: true },
      });
      if (cartRows.length === 0) {
        throw new BadRequestException('Your basket is empty');
      }
      const ids = cartRows.map((r) => r.catalogProductId);

      // Re-read every product from the catalogue now: prices move and products are
      // withdrawn, and the order is priced from what is true at checkout. A product
      // outside the buyer's catalogue categories is unavailable to it, like an
      // unlisted one.
      const products = await tx.catalogProduct.findMany({
        where: {
          id: { in: ids },
          ...(await buyerCatalogScope(tx, businessId)),
        },
        select: { id: true, sku: true, name: true, unit: true, price: true },
      });
      const byId = new Map(products.map((p) => [p.id, p]));

      const unavailable = ids.filter((id) => !byId.has(id));
      if (unavailable.length > 0) {
        throw new ConflictException({
          message:
            'Some items are no longer available. Review your basket and try again.',
          details: { productIds: unavailable },
        });
      }

      // Price every quantity across the offers, cheapest first — the same rules the
      // basket showed — and keep the sourcing plan behind it for Propanet.
      const listed = await buyerUnitPrices(tx, businessId, products);
      const plans = await planBuyerOrder(
        tx,
        this.platformDb,
        businessId,
        cartRows.map((row) => ({
          catalogProductId: row.catalogProductId,
          quantity: row.quantity,
          listedPrice:
            listed.get(row.catalogProductId) ??
            byId.get(row.catalogProductId)!.price,
        })),
      );
      const plan = (id: string) => plans.get(id)!;

      const unsourced = ids.filter(
        (id) => plan(id).buyer.availableQuantity === 0,
      );
      if (unsourced.length > 0) {
        throw new ConflictException({
          message:
            'Some items cannot be supplied right now. Remove them and try again.',
          details: { productIds: unsourced },
        });
      }
      // Never sell units no offer can cover, and never at a price nobody quoted.
      const understocked = ids.filter(
        (id) => plan(id).buyer.remainingQuantity > 0,
      );
      if (understocked.length > 0) {
        throw new ConflictException({
          message:
            'Some items do not have enough stock for the quantity ordered.',
          details: { productIds: understocked },
        });
      }

      const lines: NewOrderLine[] = cartRows.map((row) => {
        const product = byId.get(row.catalogProductId)!;
        const { tiers, unitPrice } = plan(row.catalogProductId).buyer;
        return {
          catalogProductId: product.id,
          name: product.name,
          sku: product.sku,
          unit: product.unit,
          unitPrice: unitPrice!,
          quantity: row.quantity,
          priceBreakdown: tiers,
        };
      });

      if (dto.expectedTotal !== undefined) {
        const totals = totalsOfLines(
          cartRows.map((row) => plan(row.catalogProductId).buyer.lineTotal),
          this.taxRate,
        );
        if (round2(totals.total) !== round2(dto.expectedTotal)) {
          throw new ConflictException({
            message:
              'Your basket total has changed since you last looked. Review it and place the order again.',
            details: { total: totals.total },
          });
        }
      }

      const shippingAddress = await this.resolveShippingAddress(
        tx,
        businessId,
        dto,
      );

      const { lines: orderLines, ...order } = await createBuyerOrder(
        tx,
        this.audit,
        {
          buyerBusinessId: businessId,
          userId,
          lines,
          taxRate: this.taxRate,
          shippingAddress,
          deliveryInstructions: dto.note ?? null,
          expectedDeliveryAt: dto.expectedDeliveryAt,
          placedNote: 'Order placed',
        },
      );

      // Propanet's half, in the same transaction: the plan the order was priced
      // from becomes its sourcing plan, and each supplier gets its purchase order
      // now, at the cost its offer had when the buyer was priced. The buyer's price
      // is fixed; nobody re-confirms it. Nothing here reaches the buyer.
      await this.platformDb.systemStep(tx, async () => {
        await recordCheckoutPlan(tx, this.audit, {
          orderId: order.id,
          userId,
          lines: orderLines.map((line) => ({
            orderLineId: line.id,
            allocation: plan(line.catalogProductId!).allocation,
          })),
        });
        await this.fulfilment.routeOpenShares(tx, {
          orderId: order.id,
          actorType: 'system',
          actorId: SYSTEM_ACTOR_ID,
        });
      });

      await tx.cartItem.deleteMany({ where: { businessId } });

      // Read back: routing has moved it on from "placed".
      const placed = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
        select: ORDER_FIELDS,
      });

      this.logger.log(
        `Checkout by business ${businessId}: order ${order.reference} placed (${placed.status})`,
      );
      return {
        orders: [toBuyerOrder({ order: placed, lines: orderLines }, allowed)],
      };
    });
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  /** The caller's orders with Propanet. */
  async list(query: ListOrdersQueryDto) {
    const { businessId } = this.context.getRequired();
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);

    const where: Prisma.OrderWhereInput = {
      buyerBusinessId: businessId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? referenceSearch(query.search, 'ORD', 'reference')
        : {}),
    };
    const allowed = await this.actionFilter();

    return this.tenantDb.withTenant(async (tx) => {
      const [total, orders] = await Promise.all([
        tx.order.count({ where, take: COUNT_CAP }),
        tx.order.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: ORDER_FIELDS,
        }),
      ]);
      // A count, not the lines: a page of 100 large orders would otherwise ship
      // every line of each. Counted for this page only (see countsByParent).
      const lineCount = countsByParent(
        await tx.orderLine.groupBy({
          by: ['orderId'],
          where: { orderId: { in: orders.map((order) => order.id) } },
          _count: { _all: true },
        }),
        'orderId',
      );

      return pageResult(
        orders.map((order) => ({
          ...toBuyerOrder({ order }, allowed),
          lineCount: lineCount(order.id),
        })),
        { total, page, limit },
      );
    });
  }

  async findOne(id: string) {
    const { businessId } = this.context.getRequired();
    const allowed = await this.actionFilter();

    return this.tenantDb.withTenant(async (tx) => {
      const row = await tx.order.findFirst({
        where: { id, buyerBusinessId: businessId },
        select: {
          ...ORDER_FIELDS,
          lines: { select: ORDER_LINE_FIELDS, orderBy: { id: 'asc' } },
          events: { select: ORDER_EVENT_FIELDS, orderBy: { createdAt: 'asc' } },
          priceRevisions: {
            orderBy: { proposedAt: 'desc' },
            select: REVISION_FIELDS,
          },
        },
      });
      if (!row) throw new NotFoundException('Order not found');

      const { lines, events, priceRevisions, ...order } = row;
      return toBuyerOrder({ order, lines, events, priceRevisions }, allowed);
    });
  }

  // ── Transitions ────────────────────────────────────────────────────────────

  /**
   * The buyer's one move on its order: cancelling it, before a supplier has
   * confirmed. The purchase order Propanet issued for it is cancelled in the same
   * transaction (as Propanet, in a systemStep) — a supplier confirming at that moment
   * waits on the order's row lock and then finds the order cancelled.
   */
  async transition(id: string, dto: TransitionOrderDto) {
    const { businessId, userId } = this.context.getRequired();
    const allowed = await this.actionFilter();

    await this.authz.assert(permissionForTransition(dto.status));

    return this.tenantDb.withTenant(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id, buyerBusinessId: businessId },
        select: ORDER_FIELDS,
      });
      if (!order) throw new NotFoundException('Order not found');

      if (!canTransition(order.status, dto.status, 'buyer')) {
        throw new ForbiddenException(
          `An order that is ${order.status} cannot be moved to ${dto.status} by the buyer.`,
        );
      }
      if (dto.status === OrderStatus.CANCELLED && !dto.reason?.trim()) {
        throw new BadRequestException('A cancellation reason is required');
      }

      const updated = await applyOrderTransition(tx, {
        order,
        to: dto.status,
        actorType: 'user',
        actorId: userId,
        note: dto.note ?? dto.reason,
        reason: dto.reason,
      });

      await this.audit.logTenantAction(tx, {
        action: `order.${dto.status.toLowerCase()}`,
        resource: 'order',
        resourceId: id,
        before: { status: order.status },
        after: { status: updated.status, reason: dto.reason },
      });

      if (dto.status === OrderStatus.CANCELLED) {
        await this.platformDb.systemStep(tx, () =>
          this.fulfilment.cancelOpenPurchaseOrders(tx, {
            orderId: id,
            actorType: 'system',
            actorId: SYSTEM_ACTOR_ID,
            // The buyer's reason is the buyer's words; the supplier is told only
            // that the order was cancelled.
            supplierNote: 'The order was cancelled',
            scope: 'open',
          }),
        );
      }

      return toBuyerOrder({ order: updated }, allowed);
    });
  }

  // ── Buyer-private notes ────────────────────────────────────────────────────

  /** Attach a buyer-private note. Only the buying business can read these back. */
  async addBuyerNote(orderId: string, note: string, costCenter?: string) {
    const { businessId } = this.context.getRequired();

    return this.tenantDb.withTenant(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId, buyerBusinessId: businessId },
        select: { id: true },
      });
      if (!order) throw new NotFoundException('Order not found');

      const created = await tx.orderBuyerNote.create({
        data: { orderId, businessId, note, costCenter },
        select: { id: true, note: true, costCenter: true, createdAt: true },
      });

      await this.audit.logTenantAction(tx, {
        action: 'order.note_add',
        resource: 'order',
        resourceId: orderId,
      });

      return created;
    });
  }

  async listBuyerNotes(orderId: string) {
    const { businessId } = this.context.getRequired();
    return this.tenantDb.withTenant((tx) =>
      tx.orderBuyerNote.findMany({
        where: { orderId, businessId },
        orderBy: { createdAt: 'desc' },
        select: { id: true, note: true, costCenter: true, createdAt: true },
      }),
    );
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  /**
   * The moves the CALLER may request, as opposed to their party. Resolved before a
   * tenant transaction opens: the grant is usually cached, and resolving it inside
   * would hold a second pooled connection for the lookup.
   */
  private async actionFilter(): Promise<ActionFilter> {
    const grant = await this.authz.getGrant();
    return (to) => can(grant, permissionForTransition(to));
  }

  /**
   * Where the goods go. An explicit address on the request wins; otherwise fall back
   * to the buyer's business profile, so a regular restock does not have to retype it.
   */
  private async resolveShippingAddress(
    tx: Prisma.TransactionClient,
    businessId: string,
    dto: CheckoutDto,
  ): Promise<Prisma.InputJsonValue> {
    if (dto.shippingAddress) {
      return { ...dto.shippingAddress } as Prisma.InputJsonValue;
    }
    return profileShippingAddress(tx, businessId);
  }

  private get taxRate(): number {
    return this.config.get<number>('taxRate') ?? 0;
  }
}
