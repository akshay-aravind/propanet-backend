import { Injectable } from '@nestjs/common';
import { OrderStatus, Prisma, PurchaseOrderStatus } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { requireCapability } from '../tenant/capabilities';
import { round2 } from '../common/money';

const DEFAULT_WINDOW_DAYS = 30;
const TOP_N = 5;

// Orders that represent real commercial activity. A cancelled order is history, not
// spend, and counting it would make every dashboard overstate the business.
const ACTIVE_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.SUBMITTED,
  OrderStatus.ASSIGNED,
  OrderStatus.CONFIRMED,
  OrderStatus.PACKED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
];

// The same for purchase orders: declined and cancelled ones are not sales.
const ACTIVE_PO_STATUSES: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.ISSUED,
  PurchaseOrderStatus.CONFIRMED,
  PurchaseOrderStatus.PACKED,
  PurchaseOrderStatus.OUT_FOR_DELIVERY,
  PurchaseOrderStatus.DELIVERED,
];

export interface Overview {
  role: 'buyer' | 'supplier';
  /** Which lifecycle `byStatus` counts: the buyer's orders or the supplier's purchase orders. */
  statusKind: 'order' | 'purchaseOrder';
  windowDays: number;
  orderCount: number;
  value: number;
  previousValue: number;
  changePercent: number | null;
  deliveredCount: number;
  averageOrderValue: number;
  byStatus: Record<string, number>;
  topProducts: { name: string; value: number; quantity: number }[];
}

/**
 * Tenant-facing analytics: what this business spent with Propanet, or sold to it.
 *
 * The two sides read different documents, because they ARE different documents: a
 * buyer's spend is its orders at Propanet's prices; a supplier's sales are the
 * purchase orders Propanet issued it, at the supplier's own prices. Neither figure
 * can be derived from the other, and neither side's report can see the other's.
 * One response shape, so one dashboard component renders both.
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
  ) {}

  async overview(
    role: 'buyer' | 'supplier',
    windowDays = DEFAULT_WINDOW_DAYS,
  ): Promise<Overview> {
    const ctx = this.context.getRequired();
    requireCapability(ctx, role === 'supplier' ? 'sell' : 'buy');
    const since = new Date();
    since.setDate(since.getDate() - windowDays);

    return role === 'supplier'
      ? this.supplierOverview(ctx.businessId, since, windowDays)
      : this.buyerOverview(ctx.businessId, since, windowDays);
  }

  private buyerOverview(
    businessId: string,
    since: Date,
    windowDays: number,
  ): Promise<Overview> {
    const party: Prisma.OrderWhereInput = { buyerBusinessId: businessId };
    const inWindow: Prisma.OrderWhereInput = {
      ...party,
      createdAt: { gte: since },
      status: { in: ACTIVE_ORDER_STATUSES },
    };

    return this.tenantDb.withTenant(async (tx) => {
      const [totals, byStatus, delivered, topLines, previousTotals] =
        await Promise.all([
          tx.order.aggregate({
            where: inWindow,
            _sum: { total: true },
            _count: { _all: true },
          }),
          tx.order.groupBy({
            where: { ...party, createdAt: { gte: since } },
            by: ['status'],
            _count: { _all: true },
          }),
          tx.order.count({
            where: { ...inWindow, status: OrderStatus.DELIVERED },
          }),
          // Top products by value, grouped on the snapshot `name` so a withdrawn
          // product still shows in last month's numbers. Filtered through the ORDER
          // (indexed by party) rather than the line (indexed only by order): the
          // cost tracks the tenant, not the platform.
          tx.orderLine.groupBy({
            where: { order: inWindow },
            by: ['name'],
            _sum: { lineTotal: true, quantity: true },
            orderBy: { _sum: { lineTotal: 'desc' } },
            take: TOP_N,
          }),
          tx.order.aggregate({
            where: {
              ...party,
              status: { in: ACTIVE_ORDER_STATUSES },
              createdAt: { gte: shiftBack(since, windowDays), lt: since },
            },
            _sum: { total: true },
          }),
        ]);

      return summarise({
        role: 'buyer',
        statusKind: 'order',
        windowDays,
        count: totals._count._all,
        value: totals._sum.total ?? 0,
        previous: previousTotals._sum.total ?? 0,
        delivered,
        byStatus: byStatus.map((row) => [row.status, row._count._all]),
        top: topLines.map((line) => ({
          name: line.name,
          value: line._sum.lineTotal ?? 0,
          quantity: line._sum.quantity ?? 0,
        })),
      });
    });
  }

  private supplierOverview(
    businessId: string,
    since: Date,
    windowDays: number,
  ): Promise<Overview> {
    const party: Prisma.PurchaseOrderWhereInput = { businessId };
    const inWindow: Prisma.PurchaseOrderWhereInput = {
      ...party,
      createdAt: { gte: since },
      status: { in: ACTIVE_PO_STATUSES },
    };

    return this.tenantDb.withTenant(async (tx) => {
      const [totals, byStatus, delivered, topLines, previousTotals] =
        await Promise.all([
          tx.purchaseOrder.aggregate({
            where: inWindow,
            _sum: { total: true },
            _count: { _all: true },
          }),
          tx.purchaseOrder.groupBy({
            where: { ...party, createdAt: { gte: since } },
            by: ['status'],
            _count: { _all: true },
          }),
          tx.purchaseOrder.count({
            where: { ...inWindow, status: PurchaseOrderStatus.DELIVERED },
          }),
          // Filtered through the purchase order, indexed by (business, createdAt).
          tx.purchaseOrderLine.groupBy({
            where: { purchaseOrder: inWindow },
            by: ['name'],
            _sum: { lineTotal: true, quantity: true },
            orderBy: { _sum: { lineTotal: 'desc' } },
            take: TOP_N,
          }),
          tx.purchaseOrder.aggregate({
            where: {
              ...party,
              status: { in: ACTIVE_PO_STATUSES },
              createdAt: { gte: shiftBack(since, windowDays), lt: since },
            },
            _sum: { total: true },
          }),
        ]);

      return summarise({
        role: 'supplier',
        statusKind: 'purchaseOrder',
        windowDays,
        count: totals._count._all,
        value: totals._sum.total ?? 0,
        previous: previousTotals._sum.total ?? 0,
        delivered,
        byStatus: byStatus.map((row) => [row.status, row._count._all]),
        top: topLines.map((line) => ({
          name: line.name,
          value: line._sum.lineTotal ?? 0,
          quantity: line._sum.quantity ?? 0,
        })),
      });
    });
  }
}

function summarise(input: {
  role: 'buyer' | 'supplier';
  statusKind: 'order' | 'purchaseOrder';
  windowDays: number;
  count: number;
  value: number;
  previous: number;
  delivered: number;
  byStatus: [string, number][];
  top: { name: string; value: number; quantity: number }[];
}): Overview {
  const value = round2(input.value);
  const previousValue = round2(input.previous);
  return {
    role: input.role,
    statusKind: input.statusKind,
    windowDays: input.windowDays,
    orderCount: input.count,
    value,
    previousValue,
    changePercent: percentChange(previousValue, value),
    deliveredCount: input.delivered,
    averageOrderValue: input.count > 0 ? round2(value / input.count) : 0,
    byStatus: Object.fromEntries(input.byStatus),
    topProducts: input.top.map((line) => ({
      name: line.name,
      value: round2(line.value),
      quantity: line.quantity,
    })),
  };
}

function shiftBack(date: Date, days: number): Date {
  const shifted = new Date(date);
  shifted.setDate(shifted.getDate() - days);
  return shifted;
}

/**
 * Percentage change, guarding the zero-baseline case. Growing from nothing is not
 * "infinite percent" — it is reported as null so the client can say "no prior data"
 * instead of rendering Infinity.
 */
function percentChange(from: number, to: number): number | null {
  if (from === 0) return null;
  return round2(((to - from) / from) * 100);
}
