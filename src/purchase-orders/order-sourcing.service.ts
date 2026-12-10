import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { REVIEW_FIELDS } from '../orders/order-reviews.service';
import {
  AllocationOrigin,
  AllocationStatus,
  BusinessStatus,
  OrderStatus,
  Prisma,
  PurchaseOrderStatus,
} from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { lineTotal, round2 } from '../common/money';
import { marginFigures } from '../common/pricing';
import { allocateCheapest, rankOffers } from '../sourcing/allocation';
import { loadCandidates } from '../sourcing/quantity-pricing';
import { OFFER_FIELDS, eligibleOfferWhere } from '../sourcing/sourcing';
import {
  ShareRow,
  expectedUnitCost,
  loadShares,
  shareState,
} from '../sourcing/order-sourcing';
import { lockOrder } from '../orders/order-transitions';
import {
  ORDER_EVENT_FIELDS,
  ORDER_FIELDS,
  ORDER_LINE_FIELDS,
  toPlatformOrder,
} from '../orders/orders.serializer';
import { REVISION_FIELDS, toPlatformRevision } from '../orders/price-revisions';
import { isActivePurchaseOrder } from './purchase-order-lifecycle';
import { PO_FIELDS, PO_LINE_FIELDS } from './purchase-orders.serializer';
import { FulfilmentService } from './fulfilment.service';
import {
  LineShareDto,
  PlanSourcingDto,
  RouteOrderDto,
  SetLineSourcingDto,
} from './dto/routing.dto';

type OrderLine = Prisma.OrderLineGetPayload<{
  select: typeof ORDER_LINE_FIELDS;
}>;

/** An order open for sourcing, read under its row lock. */
type OpenOrder = Prisma.OrderGetPayload<{
  select: typeof ORDER_FIELDS & {
    lines: { select: typeof ORDER_LINE_FIELDS };
  };
}>;

/** A share about to be written. */
type NewShare = Omit<
  Prisma.OrderLineAllocationCreateManyInput,
  'orderId' | 'orderLineId' | 'origin' | 'createdBy'
>;

/** Platform permission that admits a supplier's contact details. */
const CONTACTS_PERMISSION = 'platform.business.read';

/**
 * Propanet's order desk: which suppliers fill an order.
 *
 * An order normally needs nothing from here. Checkout plans each line across the
 * cheapest offers and sends the purchase orders in the same transaction, at the
 * price the buyer saw; a supplier declining is re-sourced automatically
 * (fulfilment.service.ts). Staff step in when that cannot happen — no offer covers
 * some units, or a supplier was suspended — or to move a share to another supplier:
 *
 *   re-plan from offers / choose suppliers by hand ──► purchase orders go out at once
 *
 * One order line may be split across suppliers; there is one purchase order per
 * supplier. Nothing here changes what the buyer pays: a shop order is fixed at its
 * checkout price, and a cost difference is Propanet's margin.
 *
 * Platform plane throughout; the order's row is locked before anything else, then its
 * purchase orders, then products — the order every other path takes.
 */
@Injectable()
export class OrderSourcingService {
  private readonly logger = new Logger(OrderSourcingService.name);

  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
    private readonly fulfilment: FulfilmentService,
  ) {}

  // ── Planning ─────────────────────────────────────────────────────────────

  /**
   * Re-plan lines from the live offers, cheapest first. Shares a supplier has
   * confirmed stay; everything else on those lines is superseded (and any purchase
   * order still awaiting the supplier's confirmation is withdrawn) and planned again.
   * Units no offer can cover are left unallocated for staff to source by hand.
   */
  async plan(orderId: string, dto: PlanSourcingDto) {
    return this.platformDb.withPlatform(async (tx) => {
      const order = await this.openOrder(tx, orderId);
      const lines = pickLines(order.lines, dto.orderLineIds);
      const candidates = await loadCandidates(
        tx,
        lines
          .map((line) => line.catalogProductId)
          .filter((id): id is string => Boolean(id)),
        { excludeBusinessId: order.buyerBusinessId },
      );

      await this.replaceShares(tx, order, lines, {
        origin: AllocationOrigin.STAFF,
        reason: 'Re-planned by Propanet',
        build: (line, needed) => {
          if (needed <= 0 || !line.catalogProductId) return [];
          return allocateCheapest(
            candidates.get(line.catalogProductId) ?? [],
            needed,
          ).allocations.map((share) => ({
            supplierBusinessId: share.supplierBusinessId,
            offerId: share.offerId,
            quantity: share.quantity,
            plannedUnitCost: share.unitCost,
            status: AllocationStatus.PLANNED,
          }));
        },
      });
      await this.sendAfterReplan(tx, orderId);
      return this.orderDetail(tx, orderId);
    });
  }

  /**
   * Set one line's shares by hand: which offers (or which suppliers, at an agreed
   * cost) supply how many units. The shares must add up to the units still open —
   * the line's quantity less any share a supplier has already confirmed.
   */
  async setLine(orderId: string, orderLineId: string, dto: SetLineSourcingDto) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const order = await this.openOrder(tx, orderId);
      const [line] = pickLines(order.lines, [orderLineId]);
      const shares = await this.validateShares(tx, order, line, dto.shares);

      await this.replaceShares(tx, order, [line], {
        origin: AllocationOrigin.STAFF,
        reason: 'Re-planned by Propanet',
        build: (_line, needed) => {
          const total = shares.reduce((sum, s) => sum + s.quantity, 0);
          if (total !== needed) {
            throw new BadRequestException({
              message: `The shares must add up to the ${needed} unit(s) still to source on this line.`,
              details: { orderLineId, quantity: needed },
            });
          }
          return shares.map((share) =>
            share.verifiedUnitCost === undefined
              ? share
              : {
                  ...share,
                  verifiedAt: new Date(),
                  verifiedBy: employeeId,
                  verificationNote: 'Cost agreed when sourced by hand',
                },
          );
        },
      });
      await this.sendAfterReplan(tx, orderId);
      return this.orderDetail(tx, orderId);
    });
  }

  /**
   * Source and send: plan any units that have no supplier yet from the live offers
   * (cheapest first), then issue purchase orders for every share not yet on one.
   * Normally nothing is waiting — checkout and a supplier's decline do both of these
   * themselves — so this is the retry after staff fix whatever blocked them (a
   * product with no offer, a supplier that was suspended).
   *
   * Refused if nothing could be sent: the response says which units still have no
   * supplier, or which shares' suppliers cannot take a purchase order.
   */
  async route(orderId: string, dto: RouteOrderDto) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      await this.openOrder(tx, orderId);
      const actor = { actorType: 'employee' as const, actorId: employeeId };

      const unplanned = await this.fulfilment.sourceOpenUnits(tx, {
        ...actor,
        orderId,
      });
      const { issued, blocked } = await this.fulfilment.routeOpenShares(tx, {
        ...actor,
        orderId,
        note: dto.note?.trim() || null,
      });

      if (issued.length === 0) {
        if (blocked.length > 0) {
          throw new ConflictException({
            message:
              'Some suppliers can no longer be sent purchase orders. Source their shares elsewhere.',
            details: { shareIds: blocked },
          });
        }
        if (unplanned > 0) {
          throw new ConflictException({
            message:
              'No supplier offer covers the units still open on this order. Choose suppliers by hand.',
            details: { unallocatedQuantity: unplanned },
          });
        }
        throw new ConflictException(
          'Every share of this order is already on a purchase order.',
        );
      }

      this.logger.log(
        `Order ${orderId} routed → ${issued.map((po) => po.reference).join(', ')} by ${employeeId}`,
      );
      return this.orderDetail(tx, orderId);
    });
  }

  // ── The staff view of an order ───────────────────────────────────────────

  async getOrder(orderId: string) {
    return this.platformDb.withPlatform((tx) => this.orderDetail(tx, orderId));
  }

  /**
   * One order as staff work it, in four layers:
   *   the order    — the buyer's document, its total and status, and where sourcing
   *                  stands (`sourcing.state`);
   *   each line    — what was ordered and at what price;
   *   its sourcing — the shares (supplier, planned / verified / purchase-order cost)
   *                  and every offer that could supply it, cheapest first;
   *   the suppliers — names, and contact details for staff allowed to see them.
   * Plus the purchase orders, invoices, price changes and Propanet's margin.
   */
  async orderDetail(tx: Prisma.TransactionClient, orderId: string) {
    const row = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        ...ORDER_FIELDS,
        lines: { select: ORDER_LINE_FIELDS, orderBy: { id: 'asc' } },
        events: { select: ORDER_EVENT_FIELDS, orderBy: { createdAt: 'asc' } },
        buyerBusiness: { select: { id: true, name: true, slug: true } },
        purchaseOrders: {
          orderBy: { createdAt: 'desc' },
          select: {
            ...PO_FIELDS,
            business: { select: { id: true, name: true } },
            lines: { select: PO_LINE_FIELDS, orderBy: { id: 'asc' } },
          },
        },
        invoices: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            number: true,
            status: true,
            total: true,
            amountPaid: true,
            dueDate: true,
          },
        },
        priceRevisions: {
          orderBy: { proposedAt: 'desc' },
          select: REVISION_FIELDS,
        },
        review: { select: REVIEW_FIELDS },
      },
    });
    if (!row) throw new NotFoundException('Order not found');
    const {
      lines,
      events,
      buyerBusiness,
      purchaseOrders,
      invoices,
      priceRevisions,
      review,
      ...order
    } = row;

    const shares = await loadShares(tx, orderId);
    const productIds = lines
      .map((line) => line.catalogProductId)
      .filter((id): id is string => Boolean(id));
    const [candidates, shareOffers] = await Promise.all([
      loadCandidates(tx, productIds, {
        excludeBusinessId: order.buyerBusinessId,
      }),
      tx.product.findMany({
        where: {
          id: {
            in: shares
              .map((share) => share.offerId)
              .filter((id): id is string => Boolean(id)),
          },
        },
        select: OFFER_FIELDS,
      }),
    ]);
    const offerById = new Map(shareOffers.map((offer) => [offer.id, offer]));
    const eligibleIds = new Set(
      (
        await tx.product.findMany({
          where: { id: { in: [...offerById.keys()] }, ...eligibleOfferWhere() },
          select: { id: true },
        })
      ).map((offer) => offer.id),
    );

    const supplierIds = new Set<string>([
      ...shares.map((share) => share.supplierBusinessId),
      ...[...candidates.values()].flat().map((c) => c.supplierBusinessId),
      ...purchaseOrders.map((po) => po.businessId),
    ]);
    const mayContact = this.context
      .getRequired()
      .permissions.has(CONTACTS_PERMISSION);
    const suppliers = await tx.business.findMany({
      where: { id: { in: [...supplierIds] } },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        status: true,
        ...(mayContact
          ? {
              contactEmail: true,
              contactPhone: true,
              city: true,
              country: true,
            }
          : {}),
      },
    });
    const supplierOf = new Map(
      suppliers.map((s) => [s.id, { id: s.id, name: s.name }]),
    );

    const staffIds = new Set<string>(
      [
        ...shares.flatMap((s) => [s.verifiedBy, s.createdBy]),
        ...priceRevisions.map((r) => r.proposedBy),
      ].filter((id): id is string => Boolean(id)),
    );
    const staff = new Map(
      (
        await tx.employee.findMany({
          where: { id: { in: [...staffIds] } },
          select: { id: true, email: true },
        })
      ).map((e) => [e.id, e.email]),
    );

    const viewShare = (share: ShareRow) => {
      const state = shareState(share);
      const offer = share.offerId ? offerById.get(share.offerId) : undefined;
      const expected = expectedUnitCost(share);
      const open = state === 'unrouted' || state === 'issued';
      const warnings: string[] = [];
      if (open && share.offerId && (!offer || !eligibleIds.has(offer.id))) {
        warnings.push('OFFER_UNAVAILABLE');
      }
      if (open && offer && offer.stock < share.quantity) {
        warnings.push('SHORT_ON_STOCK');
      }
      if (open && offer && share.quantity < offer.minOrderQuantity) {
        warnings.push('BELOW_MINIMUM');
      }
      if (
        state === 'unrouted' &&
        offer &&
        share.plannedUnitCost !== null &&
        round2(offer.price) !== round2(share.plannedUnitCost)
      ) {
        warnings.push('LIVE_COST_CHANGED');
      }
      const po = share.purchaseOrderLine?.purchaseOrder;
      return {
        id: share.id,
        status: share.status,
        state,
        origin: share.origin,
        quantity: share.quantity,
        supplier: supplierOf.get(share.supplierBusinessId) ?? {
          id: share.supplierBusinessId,
          name: 'Unknown supplier',
        },
        // The offer as it is NOW — beside, never instead of, the costs recorded.
        offer: offer
          ? {
              id: offer.id,
              name: offer.name,
              sku: offer.sku,
              unit: offer.unit,
              unitCost: offer.price,
              stock: offer.stock,
              eligible: eligibleIds.has(offer.id),
              minOrderQuantity: offer.minOrderQuantity,
              leadTimeDays: offer.leadTimeDays,
            }
          : null,
        plannedUnitCost: share.plannedUnitCost,
        plannedUnitPrice: share.plannedUnitPrice,
        verifiedUnitCost: share.verifiedUnitCost,
        verifiedAt: share.verifiedAt,
        verifiedBy: share.verifiedBy
          ? (staff.get(share.verifiedBy) ?? share.verifiedBy)
          : null,
        verificationNote: share.verificationNote,
        expectedUnitCost: expected,
        lineCost:
          expected === null
            ? null
            : lineTotal({ quantity: share.quantity, unitPrice: expected }),
        // Verified against planned, per unit: + means the supplier wants more.
        costChange:
          share.verifiedUnitCost !== null && share.plannedUnitCost !== null
            ? round2(share.verifiedUnitCost - share.plannedUnitCost)
            : null,
        purchaseOrder:
          po && share.purchaseOrderLine
            ? {
                id: po.id,
                reference: po.reference,
                status: po.status,
                unitCost: share.purchaseOrderLine.unitCost,
              }
            : null,
        createdAt: share.createdAt,
        createdBy: staff.get(share.createdBy) ?? null,
        supersededAt: share.supersededAt,
        supersededReason: share.supersededReason,
        warnings,
      };
    };

    const sourcedLines = lines.map((line) => {
      const mine = shares.filter((share) => share.orderLineId === line.id);
      const active = mine.filter((share) => shareState(share) !== 'superseded');
      const allocated = active.reduce((sum, s) => sum + s.quantity, 0);
      const routed = active
        .filter((s) => ['issued', 'locked'].includes(shareState(s)))
        .reduce((sum, s) => sum + s.quantity, 0);
      const costs = active.map(expectedUnitCost);
      const plannedCost = costs.every((c) => c !== null)
        ? round2(
            active.reduce(
              (sum, s) =>
                sum +
                lineTotal({
                  quantity: s.quantity,
                  unitPrice: expectedUnitCost(s)!,
                }),
              0,
            ),
          )
        : null;
      const atOrder = mine.filter(
        (s) => s.origin === AllocationOrigin.CHECKOUT,
      );
      const costAtOrder =
        atOrder.length > 0 && atOrder.every((s) => s.plannedUnitCost !== null)
          ? round2(
              atOrder.reduce(
                (sum, s) =>
                  sum +
                  lineTotal({
                    quantity: s.quantity,
                    unitPrice: s.plannedUnitCost!,
                  }),
                0,
              ),
            )
          : null;
      const allocatedByOffer = new Map<string, number>();
      for (const share of active) {
        if (share.offerId) {
          allocatedByOffer.set(
            share.offerId,
            (allocatedByOffer.get(share.offerId) ?? 0) + share.quantity,
          );
        }
      }
      const ranked = rankOffers(
        line.catalogProductId
          ? (candidates.get(line.catalogProductId) ?? [])
          : [],
      );

      return {
        ...line,
        sourcing: {
          requestedQuantity: line.quantity,
          allocatedQuantity: allocated,
          unallocatedQuantity: Math.max(0, line.quantity - allocated),
          routedQuantity: routed,
          plannedCost,
          costAtOrder,
          effectiveUnitCost:
            plannedCost !== null && allocated > 0
              ? plannedCost / allocated
              : null,
          shares: active.map(viewShare),
          history: mine
            .filter((share) => shareState(share) === 'superseded')
            .map(viewShare),
          // Every offer that could supply this line now, in sourcing order.
          offers: ranked.map((candidate, index) => ({
            offerId: candidate.offerId,
            supplier: supplierOf.get(candidate.supplierBusinessId) ?? null,
            name: candidate.offer.name,
            sku: candidate.offer.sku,
            unit: candidate.offer.unit,
            unitCost: candidate.unitCost,
            available: candidate.available,
            sellPrice: candidate.unitPrice ?? null,
            minOrderQuantity: candidate.offer.minOrderQuantity,
            leadTimeDays: candidate.offer.leadTimeDays,
            validUntil: candidate.offer.validUntil,
            preferred: Boolean(candidate.preferred),
            priority: candidate.available > 0 ? index + 1 : null,
            allocatedQuantity: allocatedByOffer.get(candidate.offerId) ?? 0,
          })),
        },
      };
    });

    const activeShares = shares.filter((s) => shareState(s) !== 'superseded');
    const unrouted = activeShares.filter((s) => shareState(s) === 'unrouted');
    const livePurchaseOrders = purchaseOrders.filter((po) =>
      isActivePurchaseOrder(po.status),
    );
    const plannedCost = sourcedLines.every(
      (l) => l.sourcing.plannedCost !== null,
    )
      ? round2(
          sourcedLines.reduce((sum, l) => sum + l.sourcing.plannedCost!, 0),
        )
      : null;
    const costAtOrder = sourcedLines.every(
      (l) => l.sourcing.costAtOrder !== null,
    )
      ? round2(
          sourcedLines.reduce((sum, l) => sum + l.sourcing.costAtOrder!, 0),
        )
      : null;
    const purchasedCost =
      livePurchaseOrders.length > 0
        ? round2(livePurchaseOrders.reduce((sum, po) => sum + po.subtotal, 0))
        : null;

    return {
      ...toPlatformOrder({ order, lines: sourcedLines, events }),
      buyerBusiness,
      // The suppliers of its live purchase orders, first issued first.
      supplierBusinesses: [
        ...new Map(
          [...livePurchaseOrders]
            .reverse()
            .map((po) => [po.business.id, po.business]),
        ).values(),
      ],
      purchaseOrders: purchaseOrders.map(({ business, ...po }) => ({
        ...po,
        supplier: business,
      })),
      invoices,
      review,
      priceRevisions: priceRevisions.map(toPlatformRevision).map((r) => ({
        ...r,
        proposedBy: staff.get(r.proposedBy) ?? r.proposedBy,
      })),
      suppliers: suppliers.map((supplier) => ({
        ...supplier,
        // Contact details are shown only to staff who may read business records.
        contactsVisible: mayContact,
      })),
      sourcing: {
        state: sourcingState({
          status: order.status,
          unallocated: sourcedLines.some(
            (l) => l.sourcing.unallocatedQuantity > 0,
          ),
          unrouted: unrouted.length > 0,
          planned: activeShares.length > 0 || livePurchaseOrders.length > 0,
        }),
        open:
          order.status === OrderStatus.SUBMITTED ||
          order.status === OrderStatus.ASSIGNED,
        unallocatedQuantity: sourcedLines.reduce(
          (sum, l) => sum + l.sourcing.unallocatedQuantity,
          0,
        ),
        unroutedShares: unrouted.length,
        costChangedShares: activeShares.filter(
          (s) =>
            s.verifiedUnitCost !== null &&
            s.plannedUnitCost !== null &&
            round2(s.verifiedUnitCost) !== round2(s.plannedUnitCost),
        ).length,
        // What the order's plan cost when the buyer ordered, what it is expected to
        // cost now (verified where verified), and what the purchase orders cost.
        costAtOrder,
        plannedCost,
        costChange:
          plannedCost !== null && costAtOrder !== null
            ? round2(plannedCost - costAtOrder)
            : null,
        purchasedCost,
      },
      // Propanet's margin: on the purchase orders once routed, else on the plan.
      margin:
        purchasedCost !== null
          ? marginFigures(order.subtotal, purchasedCost)
          : plannedCost !== null
            ? marginFigures(order.subtotal, plannedCost)
            : null,
    };
  }

  // ── internals ────────────────────────────────────────────────────────────

  /**
   * Lock an order and read it, refusing unless its sourcing can still change: while
   * it is being sourced (SUBMITTED) or awaiting its suppliers' confirmation
   * (ASSIGNED). Once every supplier has confirmed, the shares are committed.
   */
  private async openOrder(
    tx: Prisma.TransactionClient,
    orderId: string,
  ): Promise<OpenOrder> {
    await lockOrder(tx, orderId);
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        ...ORDER_FIELDS,
        lines: { select: ORDER_LINE_FIELDS, orderBy: { id: 'asc' } },
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (
      order.status !== OrderStatus.SUBMITTED &&
      order.status !== OrderStatus.ASSIGNED
    ) {
      throw new ConflictException(
        `An order that is ${order.status} is no longer being sourced.`,
      );
    }
    return order;
  }

  /**
   * Replace the changeable shares of `lines` with new ones. A share a supplier has
   * confirmed is locked and stays; the rest are superseded (kept as history), and a
   * purchase order one of them was issued on — still awaiting the supplier — is
   * withdrawn, its other shares returning to routing. `build` returns the new shares
   * for the units left to source on each line.
   */
  private async replaceShares(
    tx: Prisma.TransactionClient,
    order: OpenOrder,
    lines: OrderLine[],
    input: {
      origin: AllocationOrigin;
      reason: string;
      build: (line: OrderLine, needed: number) => NewShare[];
    },
  ) {
    const { employeeId } = this.context.getRequired();
    const shares = await loadShares(tx, order.id);

    const superseded: ShareRow[] = [];
    const withdraw = new Set<string>();
    const created: Prisma.OrderLineAllocationCreateManyInput[] = [];
    for (const line of lines) {
      const active = shares.filter(
        (s) => s.orderLineId === line.id && shareState(s) !== 'superseded',
      );
      const locked = active.filter((s) => shareState(s) === 'locked');
      const needed =
        line.quantity - locked.reduce((sum, s) => sum + s.quantity, 0);
      for (const share of active) {
        if (shareState(share) === 'locked') continue;
        superseded.push(share);
        if (shareState(share) === 'issued') {
          withdraw.add(share.purchaseOrderLine!.purchaseOrder.id);
        }
      }
      for (const share of input.build(line, needed)) {
        created.push({
          ...share,
          orderId: order.id,
          orderLineId: line.id,
          origin: input.origin,
          createdBy: employeeId,
        });
      }
    }

    if (superseded.length > 0) {
      await tx.orderLineAllocation.updateMany({
        where: { id: { in: superseded.map((s) => s.id) } },
        data: {
          status: AllocationStatus.SUPERSEDED,
          supersededAt: new Date(),
          supersededReason: input.reason,
        },
      });
    }
    // A withdrawn purchase order in a race takes its rivals with it: the share is
    // being sourced afresh, so nobody should still be able to confirm it.
    if (withdraw.size > 0) {
      const raced = await tx.purchaseOrder.findMany({
        where: { id: { in: [...withdraw] }, competitionId: { not: null } },
        select: { competitionId: true },
      });
      if (raced.length > 0) {
        const rivals = await tx.purchaseOrder.findMany({
          where: {
            competitionId: { in: raced.map((po) => po.competitionId!) },
            status: PurchaseOrderStatus.ISSUED,
          },
          select: { id: true },
        });
        for (const po of rivals) withdraw.add(po.id);
      }
    }
    for (const poId of [...withdraw].sort()) {
      const po = await tx.purchaseOrder.findUniqueOrThrow({
        where: { id: poId },
        select: PO_FIELDS,
      });
      await this.fulfilment.cancelPurchaseOrder(tx, po, {
        actorType: 'employee',
        actorId: employeeId,
        supplierNote: 'Withdrawn by Propanet',
      });
    }
    if (created.length > 0) {
      await tx.orderLineAllocation.createMany({ data: created });
    }

    await this.audit.record(tx, {
      actorType: 'employee',
      actorId: employeeId,
      businessId: null,
      action: 'order.sourcing.plan',
      resource: 'order',
      resourceId: order.id,
      before: superseded.length
        ? {
            shares: superseded.map((s) => ({
              shareId: s.id,
              supplierBusinessId: s.supplierBusinessId,
              quantity: s.quantity,
              unitCost: expectedUnitCost(s),
            })),
            withdrawnPurchaseOrders: [...withdraw],
          }
        : null,
      after: {
        origin: input.origin,
        shares: created.map((s) => ({
          orderLineId: s.orderLineId,
          supplierBusinessId: s.supplierBusinessId,
          offerId: s.offerId ?? null,
          quantity: s.quantity,
          unitCost: s.verifiedUnitCost ?? s.plannedUnitCost ?? null,
        })),
      },
    });
  }

  /**
   * Turn shares chosen by hand into rows: an offer brings its supplier and cost (and
   * must supply this line's product, for a business other than the buyer); a
   * supplier without an offer needs a cost agreed with it.
   */
  private async validateShares(
    tx: Prisma.TransactionClient,
    order: OpenOrder,
    line: OrderLine,
    input: LineShareDto[],
  ): Promise<NewShare[]> {
    const offerIds = input
      .map((s) => s.offerId)
      .filter((id): id is string => Boolean(id));
    if (new Set(offerIds).size !== offerIds.length) {
      throw new BadRequestException('Use each offer once per line');
    }
    const offers = new Map(
      (
        await tx.product.findMany({
          where: {
            id: { in: offerIds },
            catalogProductId: line.catalogProductId ?? '__none__',
            ...eligibleOfferWhere(),
          },
          select: { id: true, businessId: true, price: true },
        })
      ).map((offer) => [offer.id, offer]),
    );
    const missing = offerIds.filter((id) => !offers.has(id));
    if (missing.length > 0) {
      throw new BadRequestException({
        message:
          'Some offers do not currently supply this product. Choose another, or agree a cost with the supplier.',
        details: { offerIds: missing },
      });
    }

    const bare = input.filter((s) => !s.offerId);
    if (bare.some((s) => !s.supplierBusinessId || s.unitCost === undefined)) {
      throw new BadRequestException(
        'A share without an offer needs the supplier and the cost agreed with it',
      );
    }
    const sellerIds = [...new Set(bare.map((s) => s.supplierBusinessId!))];
    const sellers = await tx.business.findMany({
      where: {
        id: { in: sellerIds },
        canSell: true,
        status: BusinessStatus.ACTIVE,
      },
      select: { id: true },
    });
    const notSellers = sellerIds.filter(
      (id) => id === order.buyerBusinessId || !sellers.some((s) => s.id === id),
    );
    const ownOffers = [...offers.values()].filter(
      (offer) => offer.businessId === order.buyerBusinessId,
    );
    if (notSellers.length > 0 || ownOffers.length > 0) {
      throw new BadRequestException({
        message:
          'Each share must come from an active seller other than the business that placed the order',
        details: {
          supplierBusinessIds: [
            ...notSellers,
            ...ownOffers.map((offer) => offer.businessId),
          ],
        },
      });
    }

    return input.map((share) => {
      const offer = share.offerId ? offers.get(share.offerId)! : null;
      const agreed = share.unitCost;
      return {
        supplierBusinessId: offer?.businessId ?? share.supplierBusinessId!,
        offerId: offer?.id ?? null,
        quantity: share.quantity,
        plannedUnitCost: offer?.price ?? null,
        ...(agreed !== undefined
          ? { status: AllocationStatus.VERIFIED, verifiedUnitCost: agreed }
          : { status: AllocationStatus.PLANNED }),
      };
    });
  }

  /**
   * After re-planning, the new shares go to their suppliers at once — there is no
   * separate approval step. Units no offer covers leave the order in routing for
   * staff to source by hand; a share whose supplier cannot take a purchase order
   * stays unsent and the order shows it as ready to send.
   */
  private async sendAfterReplan(tx: Prisma.TransactionClient, orderId: string) {
    const { employeeId } = this.context.getRequired();
    await this.fulfilment.routeOpenShares(tx, {
      orderId,
      actorType: 'employee',
      actorId: employeeId,
    });
  }
}

/** The lines named, in the order's order; all of them when none are named. */
function pickLines(lines: OrderLine[], ids?: string[]): OrderLine[] {
  if (!ids || ids.length === 0) return lines;
  const unknown = ids.filter((id) => !lines.some((line) => line.id === id));
  if (unknown.length > 0) {
    throw new NotFoundException({
      message: 'Some lines are not on this order',
      details: { orderLineIds: unknown },
    });
  }
  return lines.filter((line) => ids.includes(line.id));
}

/**
 * Where sourcing stands, as the one thing staff need to do next:
 *   NEEDS_PLAN      — some units have no supplier (no offer covers them)
 *   READY_TO_ROUTE  — planned, but some shares could not be sent (a supplier was
 *                     suspended, say): source them elsewhere or send again
 *   ROUTED          — with the suppliers
 *   CLOSED          — delivered or cancelled
 */
export type SourcingState =
  | 'NEEDS_PLAN'
  | 'READY_TO_ROUTE'
  | 'ROUTED'
  | 'CLOSED';

export function sourcingState(input: {
  status: OrderStatus;
  unallocated: boolean;
  unrouted: boolean;
  planned: boolean;
}): SourcingState {
  if (
    input.status === OrderStatus.CANCELLED ||
    input.status === OrderStatus.DELIVERED
  ) {
    return 'CLOSED';
  }
  if (
    input.status !== OrderStatus.SUBMITTED &&
    !(input.status === OrderStatus.ASSIGNED && input.unrouted)
  ) {
    return 'ROUTED';
  }
  if (!input.planned || input.unallocated) return 'NEEDS_PLAN';
  return input.unrouted ? 'READY_TO_ROUTE' : 'ROUTED';
}
