import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ActorType,
  AllocationOrigin,
  AllocationStatus,
  BusinessStatus,
  OrderStatus,
  Prisma,
  PurchaseOrderStatus,
} from '@prisma/client';
import { AuditService } from '../common/audit/audit.service';
import { round2 } from '../common/money';
import { refreshAvailability } from '../sourcing/sourcing';
import { allocateCheapest, rankOffers } from '../sourcing/allocation';
import {
  SourcingCandidate,
  loadCandidates,
} from '../sourcing/quantity-pricing';
import {
  ShareRow,
  expectedUnitCost,
  loadShares,
  shareState,
} from '../sourcing/order-sourcing';
import { applyOrderTransition } from '../orders/order-transitions';
import { canTransition } from '../orders/order-lifecycle';
import {
  BUYER_NOTE_FOR,
  ORDER_STEP_OF,
  isActivePurchaseOrder,
} from './purchase-order-lifecycle';
import {
  NewPurchaseOrderLine,
  PurchaseOrderRef,
  applyPurchaseOrderTransition,
  issuePurchaseOrder,
  raisePayable,
} from './purchase-order-transitions';
import { PO_FIELDS } from './purchase-orders.serializer';

type Actor = { actorType: ActorType; actorId: string };

/** The forward path of a buyer's order once placed; CANCELLED stands apart. */
const ORDER_PATH: readonly OrderStatus[] = [
  OrderStatus.SUBMITTED,
  OrderStatus.ASSIGNED,
  OrderStatus.CONFIRMED,
  OrderStatus.PACKED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
];

/**
 * Propanet's side of fulfilment: what follows on the buyer's order and in Propanet's
 * books when a purchase order moves.
 *
 * One order can be fulfilled by several purchase orders — one per supplier share of
 * its lines (sourcing/order-sourcing.ts). The buyer sees one order, and it moves only
 * as far as ALL of its purchase orders have: confirmed once every share is confirmed,
 * delivered once every share is delivered. While any units are not on a live
 * purchase order (not yet routed, or declined), the order is in routing.
 *
 * The supplier moves its purchase order; the buyer tracks its order; neither can see
 * the other's document. These methods keep the two in step and always run with
 * Propanet's scope — inside withPlatform() on the staff plane, or inside a
 * systemStep() of the supplier's or buyer's own transaction — so both documents move
 * in ONE transaction. A confirmation racing a cancellation therefore ends with both
 * documents confirmed or both cancelled, never one of each.
 */
@Injectable()
export class FulfilmentService {
  constructor(
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  private get taxRate(): number {
    return this.config.get<number>('taxRate') ?? 0;
  }

  /**
   * After a purchase order moved (its own row, stock and timeline already written):
   * take a declined share out of the sourcing plan, bring the buyer's order to where
   * its purchase orders now stand, raise the supplier payable on delivery, and
   * refresh the availability of any catalogue product whose stock changed.
   */
  async afterPurchaseOrderMove(
    tx: Prisma.TransactionClient,
    input: Actor & {
      before: PurchaseOrderRef;
      to: PurchaseOrderStatus;
      touchedCatalogProductIds: string[];
    },
  ): Promise<void> {
    const competitionId = input.before.competitionId ?? null;
    if (competitionId && input.to === PurchaseOrderStatus.CONFIRMED) {
      await this.awardCompetition(tx, {
        actorType: input.actorType,
        actorId: input.actorId,
        winnerPoId: input.before.id,
        competitionId,
      });
    }

    if (input.to === PurchaseOrderStatus.DECLINED) {
      // The supplier cannot supply these shares: they leave the plan, and the units
      // are sourced again straight away — by another supplier still in the race for
      // them, else from the next cheapest offers, never from the supplier that
      // declined. The buyer's price is fixed, so nothing reaches the buyer; units no
      // other offer covers wait for Propanet.
      const declined = await supersedeSharesOf(
        tx,
        input.before.id,
        'Declined by the supplier',
      );
      const exclude = new Map(
        declined.map((share) => [
          share.orderLineId,
          new Set([share.supplierBusinessId]),
        ]),
      );
      if (competitionId && declined.length > 0) {
        const promoted = await this.promoteRival(tx, {
          actorType: input.actorType,
          actorId: input.actorId,
          competitionId,
        });
        if (!promoted) {
          // Everyone in the race declined: none of them is asked again.
          const refused = await tx.purchaseOrder.findMany({
            where: { competitionId, status: PurchaseOrderStatus.DECLINED },
            select: { businessId: true },
          });
          for (const set of exclude.values()) {
            for (const po of refused) set.add(po.businessId);
          }
        }
      }
      await this.sourceOpenUnits(tx, {
        orderId: input.before.orderId,
        actorType: input.actorType,
        actorId: input.actorId,
        exclude,
      });
      await this.routeOpenShares(tx, {
        orderId: input.before.orderId,
        actorType: input.actorType,
        actorId: input.actorId,
      });
    }

    await this.syncOrderStatus(tx, {
      orderId: input.before.orderId,
      actorType: input.actorType,
      actorId: input.actorId,
    });

    if (input.to === PurchaseOrderStatus.DELIVERED) {
      const po = await tx.purchaseOrder.findUniqueOrThrow({
        where: { id: input.before.id },
        select: { id: true, businessId: true, total: true, currency: true },
      });
      const payable = await raisePayable(tx, po);
      await this.audit.record(tx, {
        actorType: input.actorType,
        actorId: input.actorId,
        businessId: po.businessId,
        action: 'payable.raise',
        resource: 'supplier_payable',
        resourceId: payable.id,
        after: { reference: payable.reference, amount: po.total },
      });
    }

    await refreshAvailability(tx, input.touchedCatalogProductIds);
  }

  /**
   * Move the buyer's order to where its sourcing stands (targetStatus): the furthest
   * step EVERY live purchase order has reached, or back to routing while any units
   * have no supplier. Moves one step at a time along the lifecycle, so the buyer's
   * timeline never skips a step.
   *
   * The caller holds the order's row lock. A cancelled order is never moved: a
   * purchase-order step arriving after the order was cancelled must not stand.
   */
  async syncOrderStatus(
    tx: Prisma.TransactionClient,
    input: Actor & { orderId: string; note?: string | null },
  ): Promise<OrderStatus> {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: input.orderId },
      select: {
        id: true,
        status: true,
        buyerBusinessId: true,
        lines: { select: { id: true, quantity: true } },
        purchaseOrders: {
          select: {
            status: true,
            lines: { select: { orderLineId: true, quantity: true } },
          },
        },
        allocations: {
          where: { status: { not: AllocationStatus.SUPERSEDED } },
          select: {
            orderLineId: true,
            quantity: true,
            purchaseOrderLine: {
              select: { purchaseOrder: { select: { status: true } } },
            },
          },
        },
      },
    });
    if (order.status === OrderStatus.CANCELLED) {
      throw new ConflictException(
        'The order this purchase order fulfils has been cancelled. Refresh and try again.',
      );
    }

    const target = targetStatus({
      ...order,
      // Shares planned but not on a live purchase order: being (re-)routed.
      unroutedShares: order.allocations.filter(
        (share) =>
          !share.purchaseOrderLine ||
          !isActivePurchaseOrder(share.purchaseOrderLine.purchaseOrder.status),
      ),
    });
    let current: OrderStatus = order.status;
    if (target === current) return current;

    const from = ORDER_PATH.indexOf(current);
    const to = ORDER_PATH.indexOf(target);
    const steps =
      to > from
        ? ORDER_PATH.slice(from + 1, to + 1)
        : // Backwards only from ASSIGNED, when a share is declined or withdrawn.
          [target];

    for (const next of steps) {
      if (!canTransition(current, next, 'platform')) {
        throw new ConflictException(
          'The order this purchase order fulfils has changed. Refresh and try again.',
        );
      }
      await applyOrderTransition(tx, {
        order: {
          id: order.id,
          status: current,
          buyerBusinessId: order.buyerBusinessId,
        },
        to: next,
        actorType: input.actorType,
        actorId: input.actorId,
        note:
          next === OrderStatus.ASSIGNED && input.note
            ? input.note
            : BUYER_NOTE_FOR[next],
      });
      await this.audit.record(tx, {
        actorType: input.actorType,
        actorId: input.actorId,
        businessId: order.buyerBusinessId,
        action: `order.${next.toLowerCase()}`,
        resource: 'order',
        resourceId: order.id,
        before: { status: current },
        after: { status: next },
      });
      current = next;
    }
    return current;
  }

  /**
   * Plan every unit of an order that has no supplier yet, from the live offers,
   * cheapest first (allocation.ts). Shares are planned at each offer's cost to
   * Propanet now; `exclude` keeps a supplier off a line (one that just declined it).
   * Units no offer can cover stay unplanned for staff to source by hand. Returns how
   * many units were left unplanned.
   *
   * The caller holds the order's row lock and runs as Propanet.
   */
  async sourceOpenUnits(
    tx: Prisma.TransactionClient,
    input: Actor & {
      orderId: string;
      exclude?: Map<string, Set<string>>;
    },
  ): Promise<number> {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: input.orderId },
      select: {
        id: true,
        buyerBusinessId: true,
        lines: {
          select: { id: true, quantity: true, catalogProductId: true },
          orderBy: { id: 'asc' },
        },
        allocations: {
          where: { status: { not: AllocationStatus.SUPERSEDED } },
          select: { orderLineId: true, quantity: true },
        },
      },
    });
    const planned = new Map<string, number>();
    for (const share of order.allocations) {
      planned.set(
        share.orderLineId,
        (planned.get(share.orderLineId) ?? 0) + share.quantity,
      );
    }
    const open = order.lines
      .map((line) => ({
        line,
        needed: line.quantity - (planned.get(line.id) ?? 0),
      }))
      .filter((entry) => entry.needed > 0 && entry.line.catalogProductId);
    if (open.length === 0) return 0;

    const candidates = await loadCandidates(
      tx,
      open.map((entry) => entry.line.catalogProductId!),
      { excludeBusinessId: order.buyerBusinessId },
    );

    let unplanned = 0;
    const rows: Prisma.OrderLineAllocationCreateManyInput[] = [];
    for (const { line, needed } of open) {
      const excluded = input.exclude?.get(line.id) ?? new Set<string>();
      const result = allocateCheapest(
        (candidates.get(line.catalogProductId!) ?? []).filter(
          (candidate) => !excluded.has(candidate.supplierBusinessId),
        ),
        needed,
      );
      unplanned += result.remainingQuantity;
      for (const share of result.allocations) {
        rows.push({
          orderId: order.id,
          orderLineId: line.id,
          supplierBusinessId: share.supplierBusinessId,
          offerId: share.offerId,
          quantity: share.quantity,
          plannedUnitCost: share.unitCost,
          plannedUnitPrice: share.unitPrice,
          origin: AllocationOrigin.SYSTEM,
          status: AllocationStatus.PLANNED,
          createdBy: input.actorId,
        });
      }
    }
    if (rows.length > 0) {
      await tx.orderLineAllocation.createMany({ data: rows });
      await this.audit.record(tx, {
        actorType: input.actorType,
        actorId: input.actorId,
        businessId: null,
        action: 'order.sourcing.plan',
        resource: 'order',
        resourceId: order.id,
        after: {
          origin: AllocationOrigin.SYSTEM,
          shares: rows.map((row) => ({
            orderLineId: row.orderLineId,
            supplierBusinessId: row.supplierBusinessId,
            offerId: row.offerId,
            quantity: row.quantity,
            unitCost: row.plannedUnitCost,
          })),
          unplanned,
        },
      });
    }
    return unplanned;
  }

  /**
   * Issue purchase orders for every share not on a live purchase order: one per
   * supplier, at the share's cost (agreed by staff, else the offer's cost when it was
   * planned). Then bring the buyer's order to where its purchase orders stand.
   *
   * A share whose supplier can no longer be sent a purchase order (suspended, no
   * longer selling, or the buyer itself) is left unrouted and returned as `blocked`,
   * for staff to source elsewhere — nothing else on the order waits for it.
   *
   * The caller holds the order's row lock and runs as Propanet.
   */
  async routeOpenShares(
    tx: Prisma.TransactionClient,
    input: Actor & { orderId: string; note?: string | null },
  ): Promise<{
    issued: { id: string; reference: string; supplierBusinessId: string }[];
    blocked: string[];
  }> {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: input.orderId },
      select: {
        id: true,
        reference: true,
        status: true,
        buyerBusinessId: true,
        subtotal: true,
        shippingAddress: true,
        deliveryInstructions: true,
        lines: {
          select: {
            id: true,
            name: true,
            sku: true,
            unit: true,
            catalogProductId: true,
          },
        },
      },
    });
    if (order.status === OrderStatus.CANCELLED) {
      return { issued: [], blocked: [] };
    }

    const allShares = await loadShares(tx, order.id);
    const unrouted = allShares.filter(
      (share) => shareState(share) === 'unrouted',
    );
    if (unrouted.length === 0) return { issued: [], blocked: [] };

    const supplierIds = [
      ...new Set(unrouted.map((share) => share.supplierBusinessId)),
    ].sort();
    const sellers = new Set(
      (
        await tx.business.findMany({
          where: {
            id: { in: supplierIds },
            canSell: true,
            status: BusinessStatus.ACTIVE,
          },
          select: { id: true },
        })
      ).map((seller) => seller.id),
    );
    const routable = (share: ShareRow) =>
      share.supplierBusinessId !== order.buyerBusinessId &&
      sellers.has(share.supplierBusinessId) &&
      expectedUnitCost(share) !== null;
    const blocked = unrouted.filter((share) => !routable(share));

    const offers = new Map(
      (
        await tx.product.findMany({
          where: {
            id: {
              in: unrouted
                .map((share) => share.offerId)
                .filter((id): id is string => Boolean(id)),
            },
          },
          select: {
            id: true,
            businessId: true,
            name: true,
            sku: true,
            unit: true,
          },
        })
      ).map((offer) => [offer.id, offer]),
    );
    const lineOf = new Map(order.lines.map((line) => [line.id, line]));

    const issued: {
      id: string;
      reference: string;
      supplierBusinessId: string;
      cost: number;
      competitionId?: string;
    }[] = [];
    const send = async (
      supplierId: string,
      poLines: NewPurchaseOrderLine[],
      competitionId?: string,
    ) => {
      const po = await issuePurchaseOrder(tx, {
        orderId: order.id,
        supplierBusinessId: supplierId,
        lines: poLines,
        taxRate: this.taxRate,
        shippingAddress: (order.shippingAddress ??
          null) as Prisma.InputJsonValue | null,
        deliveryInstructions: order.deliveryInstructions,
        issuedBy: input.actorId,
        actorType: input.actorType,
        competitionId,
        note: competitionId
          ? 'Issued by Propanet to more than one supplier: the first to confirm keeps it'
          : undefined,
      });
      await this.audit.record(tx, {
        actorType: input.actorType,
        actorId: input.actorId,
        businessId: supplierId,
        action: 'purchase_order.issue',
        resource: 'purchase_order',
        resourceId: po.id,
        after: {
          reference: po.reference,
          total: po.total,
          competing: Boolean(competitionId),
        },
      });
      issued.push({
        id: po.id,
        reference: po.reference,
        supplierBusinessId: supplierId,
        cost: po.subtotal,
        competitionId,
      });
      return po;
    };
    const lineFor = (share: ShareRow, supplierId: string) => {
      const line = lineOf.get(share.orderLineId)!;
      // Stock is committed only against the supplier's own offer.
      const offer = share.offerId ? offers.get(share.offerId) : undefined;
      const own = offer?.businessId === supplierId ? offer : undefined;
      return {
        orderLineId: line.id,
        productId: own?.id ?? null,
        name: own?.name ?? line.name,
        sku: own?.sku ?? line.sku,
        unit: own?.unit ?? line.unit,
        quantity: share.quantity,
        unitCost: expectedUnitCost(share)!,
      };
    };

    // Suppliers tied on cost race for a share: each gets it on a purchase order of
    // its own, and the first to confirm keeps it (awardCompetition).
    const rivals = await this.tiedRivals(tx, {
      buyerBusinessId: order.buyerBusinessId,
      lines: order.lines,
      shares: allShares,
      candidates: unrouted.filter(routable),
    });

    for (const share of unrouted.filter(
      (s) => routable(s) && (rivals.get(s.id)?.length ?? 0) > 0,
    )) {
      const competitionId = randomUUID();
      const po = await send(
        share.supplierBusinessId,
        [lineFor(share, share.supplierBusinessId)],
        competitionId,
      );
      await tx.orderLineAllocation.update({
        where: { id: share.id },
        data: { purchaseOrderLineId: po.lines[0].id },
      });
      for (const rival of rivals.get(share.id)!) {
        await send(
          rival.supplierBusinessId,
          [
            {
              orderLineId: share.orderLineId,
              productId: rival.offer.id,
              name: rival.offer.name,
              sku: rival.offer.sku,
              unit: rival.offer.unit,
              quantity: share.quantity,
              unitCost: rival.unitCost,
            },
          ],
          competitionId,
        );
      }
    }

    for (const supplierId of supplierIds) {
      const group = unrouted.filter(
        (share) =>
          share.supplierBusinessId === supplierId &&
          routable(share) &&
          (rivals.get(share.id)?.length ?? 0) === 0,
      );
      if (group.length === 0) continue;
      const po = await send(
        supplierId,
        group.map((share) => lineFor(share, supplierId)),
      );
      for (const [index, share] of group.entries()) {
        await tx.orderLineAllocation.update({
          where: { id: share.id },
          data: { purchaseOrderLineId: po.lines[index].id },
        });
      }
    }

    await this.syncOrderStatus(tx, {
      orderId: order.id,
      actorType: input.actorType,
      actorId: input.actorId,
      note: input.note,
    });

    if (issued.length > 0) {
      // Which suppliers fulfil which order, at what cost against what price, is
      // Propanet's own record: a platform event, in nobody's tenant feed.
      await this.audit.record(tx, {
        actorType: input.actorType,
        actorId: input.actorId,
        businessId: null,
        action: 'order.route',
        resource: 'order',
        resourceId: order.id,
        after: {
          purchaseOrders: issued,
          // What it will cost once each race is settled: one purchase order per race.
          cost: round2(
            issued
              .filter(
                (po, index) =>
                  !po.competitionId ||
                  issued.findIndex(
                    (p) => p.competitionId === po.competitionId,
                  ) === index,
              )
              .reduce((sum, po) => sum + po.cost, 0),
          ),
          price: order.subtotal,
          blockedShares: blocked.map((share) => share.id),
        },
      });
    }
    return {
      issued: issued.map(({ id, reference, supplierBusinessId }) => ({
        id,
        reference,
        supplierBusinessId,
      })),
      blocked: blocked.map((share) => share.id),
    };
  }

  /**
   * The suppliers tied with each share: for a share planned from the offers (not a
   * cost staff agreed by hand), every other eligible offer at exactly the same cost
   * that can supply the WHOLE share on its own, from a supplier with no other share of
   * that line. One offer per supplier. A share with no such offer goes out as usual.
   *
   * Units the cheapest suppliers cannot cover alone are still split across them by
   * the allocation, cheapest first; only a share that more than one supplier could
   * fill at the same cost is raced.
   */
  private async tiedRivals(
    tx: Prisma.TransactionClient,
    input: {
      buyerBusinessId: string;
      lines: { id: string; catalogProductId: string | null }[];
      shares: ShareRow[];
      candidates: ShareRow[];
    },
  ): Promise<Map<string, SourcingCandidate[]>> {
    const result = new Map<string, SourcingCandidate[]>();
    const racing = input.candidates.filter(
      (share) => share.status === AllocationStatus.PLANNED && share.offerId,
    );
    if (racing.length === 0) return result;

    const productOf = new Map(
      input.lines.map((line) => [line.id, line.catalogProductId]),
    );
    const offers = await loadCandidates(
      tx,
      racing
        .map((share) => productOf.get(share.orderLineId))
        .filter((id): id is string => Boolean(id)),
      { excludeBusinessId: input.buyerBusinessId },
    );
    const onLine = new Map<string, Set<string>>();
    for (const share of input.shares) {
      if (share.status === AllocationStatus.SUPERSEDED) continue;
      const set = onLine.get(share.orderLineId) ?? new Set<string>();
      set.add(share.supplierBusinessId);
      onLine.set(share.orderLineId, set);
    }

    for (const share of racing) {
      const productId = productOf.get(share.orderLineId);
      const cost = expectedUnitCost(share);
      if (!productId || cost === null) continue;
      const taken = onLine.get(share.orderLineId) ?? new Set<string>();
      const seen = new Set<string>();
      const tied = rankOffers(offers.get(productId) ?? []).filter((offer) => {
        const ok =
          !taken.has(offer.supplierBusinessId) &&
          !seen.has(offer.supplierBusinessId) &&
          round2(offer.unitCost) === round2(cost) &&
          offer.available >= share.quantity;
        if (ok) seen.add(offer.supplierBusinessId);
        return ok;
      });
      if (tied.length > 0) result.set(share.id, tied);
    }
    return result;
  }

  /**
   * A supplier in a race confirmed first: the other purchase orders of the race are
   * cancelled, in this same transaction (any other supplier confirming waits on the
   * order's lock and then finds its purchase order cancelled). If the winner was not
   * the supplier the share was planned with, the share moves to it — the order-time
   * share is kept as history — at the winner's cost; the buyer's price never moves.
   */
  private async awardCompetition(
    tx: Prisma.TransactionClient,
    input: Actor & { winnerPoId: string; competitionId: string },
  ): Promise<void> {
    const others = await tx.purchaseOrder.findMany({
      where: {
        competitionId: input.competitionId,
        id: { not: input.winnerPoId },
        status: PurchaseOrderStatus.ISSUED,
      },
      orderBy: { id: 'asc' },
      select: PO_FIELDS,
    });
    for (const po of others) {
      await this.cancelPurchaseOrder(tx, po, {
        actorType: input.actorType,
        actorId: input.actorId,
        supplierNote: 'Another supplier confirmed this order first',
      });
    }
    await this.moveShareTo(
      tx,
      input,
      input.winnerPoId,
      'Another supplier confirmed first',
    );
  }

  /**
   * The supplier a raced share was planned with declined, while others in the race
   * are still deciding: the share moves to one of them (the first issued), whose
   * purchase order is already out, and the race goes on among the rest. Returns
   * whether a rival took it over.
   */
  private async promoteRival(
    tx: Prisma.TransactionClient,
    input: Actor & { competitionId: string },
  ): Promise<boolean> {
    const next = await tx.purchaseOrder.findFirst({
      where: {
        competitionId: input.competitionId,
        status: PurchaseOrderStatus.ISSUED,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    if (!next) return false;
    await this.moveShareTo(tx, input, next.id, 'Declined by the supplier');
    return true;
  }

  /**
   * Point a race's share at the purchase order `poId` (its one line): a no-op when the
   * share already is, otherwise the current share is superseded and a new one created
   * for that purchase order's supplier, offer and cost.
   */
  private async moveShareTo(
    tx: Prisma.TransactionClient,
    input: Actor & { competitionId: string },
    poId: string,
    reason: string,
  ): Promise<void> {
    const line = await tx.purchaseOrderLine.findFirstOrThrow({
      where: { purchaseOrderId: poId },
      select: {
        id: true,
        orderLineId: true,
        productId: true,
        quantity: true,
        unitCost: true,
        purchaseOrder: { select: { orderId: true, businessId: true } },
      },
    });
    const linked = await tx.orderLineAllocation.findFirst({
      where: {
        purchaseOrderLineId: line.id,
        status: { not: AllocationStatus.SUPERSEDED },
      },
      select: { id: true },
    });
    if (linked) return;

    const current = await tx.orderLineAllocation.findFirst({
      where: {
        orderLineId: line.orderLineId ?? undefined,
        purchaseOrderLine: {
          purchaseOrder: { competitionId: input.competitionId },
        },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, plannedUnitPrice: true },
    });
    if (current && current.status !== AllocationStatus.SUPERSEDED) {
      await tx.orderLineAllocation.update({
        where: { id: current.id },
        data: {
          status: AllocationStatus.SUPERSEDED,
          supersededAt: new Date(),
          supersededReason: reason,
        },
      });
    }
    await tx.orderLineAllocation.create({
      data: {
        orderId: line.purchaseOrder.orderId,
        orderLineId: line.orderLineId,
        supplierBusinessId: line.purchaseOrder.businessId,
        offerId: line.productId,
        quantity: line.quantity,
        plannedUnitCost: line.unitCost,
        plannedUnitPrice: current?.plannedUnitPrice ?? null,
        origin: AllocationOrigin.SYSTEM,
        status: AllocationStatus.PLANNED,
        purchaseOrderLineId: line.id,
        createdBy: input.actorId,
      },
    });
    await this.audit.record(tx, {
      actorType: input.actorType,
      actorId: input.actorId,
      businessId: null,
      action: 'order.sourcing.race',
      resource: 'order',
      resourceId: line.purchaseOrder.orderId,
      after: {
        competitionId: input.competitionId,
        purchaseOrderId: poId,
        supplierBusinessId: line.purchaseOrder.businessId,
        reason,
      },
    });
  }

  /**
   * Cancel an order's open purchase orders — because the order was cancelled
   * (`scope: 'open'`: every one not yet delivered) or is going back to routing
   * (`scope: 'issued'`: only those the supplier has not confirmed; a confirmed share
   * stays with its supplier). Releases stock a supplier had committed.
   *
   * `supplierNote` is what the supplier reads on its timeline. Callers pass Propanet's
   * own words: a buyer's cancellation reason is the buyer's text and stays with the
   * buyer.
   */
  async cancelOpenPurchaseOrders(
    tx: Prisma.TransactionClient,
    input: Actor & {
      orderId: string;
      supplierNote: string;
      scope: 'open' | 'issued';
    },
  ) {
    const open = await tx.purchaseOrder.findMany({
      where: {
        orderId: input.orderId,
        status:
          input.scope === 'issued'
            ? PurchaseOrderStatus.ISSUED
            : {
                notIn: [
                  PurchaseOrderStatus.DECLINED,
                  PurchaseOrderStatus.CANCELLED,
                  PurchaseOrderStatus.DELIVERED,
                ],
              },
      },
      orderBy: { id: 'asc' },
      select: PO_FIELDS,
    });
    const cancelled: Awaited<ReturnType<typeof this.cancelPurchaseOrder>>[] =
      [];
    for (const po of open) {
      cancelled.push(await this.cancelPurchaseOrder(tx, po, input));
    }
    return cancelled;
  }

  /** Cancel one purchase order (re-planning moved its share elsewhere, say). */
  async cancelPurchaseOrder(
    tx: Prisma.TransactionClient,
    po: Prisma.PurchaseOrderGetPayload<{ select: typeof PO_FIELDS }>,
    input: Actor & { supplierNote: string },
  ) {
    const { updated, touchedCatalogProductIds } =
      await applyPurchaseOrderTransition(tx, {
        po,
        to: PurchaseOrderStatus.CANCELLED,
        actorType: input.actorType,
        actorId: input.actorId,
        reason: input.supplierNote,
      });
    await refreshAvailability(tx, touchedCatalogProductIds);

    await this.audit.record(tx, {
      actorType: input.actorType,
      actorId: input.actorId,
      businessId: po.businessId,
      action: 'purchase_order.cancelled',
      resource: 'purchase_order',
      resourceId: po.id,
      before: { status: po.status },
      after: { status: updated.status, reason: input.supplierNote },
    });
    return updated;
  }
}

/**
 * Where an order belongs, given its sourcing:
 *
 *   - In routing (SUBMITTED) while any line has units with no supplier at all —
 *     neither on a live purchase order nor planned (a supplier declined, say).
 *   - Where it is, if SUBMITTED or ASSIGNED, while some units are planned but not
 *     yet on a purchase order: an order being sourced stays in routing, and an order
 *     Propanet is re-routing stays with its suppliers — which supplier fills it is
 *     not the buyer's business, so a re-route never shows on the buyer's timeline.
 *   - Otherwise the step its slowest live purchase order has reached.
 *
 * An order with no lines is left where it is.
 */
export function targetStatus(order: {
  status: OrderStatus;
  lines: { id: string; quantity: number }[];
  purchaseOrders: {
    status: PurchaseOrderStatus;
    lines: { orderLineId: string; quantity: number }[];
  }[];
  unroutedShares?: { orderLineId: string; quantity: number }[];
}): OrderStatus {
  if (order.lines.length === 0) return order.status;
  const live = order.purchaseOrders.filter((po) =>
    isActivePurchaseOrder(po.status),
  );
  const unrouted = order.unroutedShares ?? [];

  const sourced = new Map<string, number>();
  const add = (orderLineId: string, quantity: number) =>
    sourced.set(orderLineId, (sourced.get(orderLineId) ?? 0) + quantity);
  for (const po of live) {
    for (const line of po.lines) add(line.orderLineId, line.quantity);
  }
  for (const share of unrouted) add(share.orderLineId, share.quantity);

  const fullySourced = order.lines.every(
    (line) => (sourced.get(line.id) ?? 0) >= line.quantity,
  );
  if (!fullySourced) return OrderStatus.SUBMITTED;
  if (unrouted.length > 0) {
    return order.status === OrderStatus.ASSIGNED
      ? OrderStatus.ASSIGNED
      : OrderStatus.SUBMITTED;
  }
  if (live.length === 0) return OrderStatus.SUBMITTED;

  return live
    .map((po) => ORDER_STEP_OF[po.status]!)
    .reduce((slowest, step) =>
      ORDER_PATH.indexOf(step) < ORDER_PATH.indexOf(slowest) ? step : slowest,
    );
}

/**
 * Take every share issued on one purchase order out of the sourcing plan. Returns
 * the shares taken out, so the caller can source their units elsewhere.
 */
async function supersedeSharesOf(
  tx: Prisma.TransactionClient,
  purchaseOrderId: string,
  reason: string,
): Promise<{ orderLineId: string; supplierBusinessId: string }[]> {
  const where = {
    status: { not: AllocationStatus.SUPERSEDED },
    purchaseOrderLine: { purchaseOrderId },
  };
  const shares = await tx.orderLineAllocation.findMany({
    where,
    select: { orderLineId: true, supplierBusinessId: true },
  });
  await tx.orderLineAllocation.updateMany({
    where,
    data: {
      status: AllocationStatus.SUPERSEDED,
      supersededAt: new Date(),
      supersededReason: reason,
    },
  });
  return shares;
}
