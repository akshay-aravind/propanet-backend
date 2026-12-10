import { Injectable } from '@nestjs/common';
import {
  BusinessStatus,
  InvoiceStatus,
  OrderStatus,
  PayableStatus,
  PurchaseOrderStatus,
  ProductRequestStatus,
} from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { WorkService } from '../work/work.service';
import { round2 } from '../common/money';

// How far back the trend series runs. Thirty days is what fits a dashboard chart
// without turning the query into a reporting job.
const TREND_DAYS = 30;

/**
 * How long one computed overview is served before it is recomputed.
 *
 * Why a cache here and nowhere else: every figure on this dashboard is an aggregate
 * over the WHOLE orders (or products) table, so its cost grows with all history, not
 * with a page. Measured at 1M orders: ~1.3 s of full-table scans per load, heading
 * past the statement timeout by 10M. The numbers are identical for every staff member
 * allowed to see them, and a minute of staleness on a platform overview misleads
 * nobody — the routing queue and every list behind these tiles stay live.
 *
 * In-process on purpose: no Redis to be unavailable, and with N API instances the
 * database does this work N times a minute rather than once per page view. Invalidation
 * is by time only. When this stops being enough (the uncached computation itself
 * nearing the statement timeout), the next step is a rollup table maintained as
 * orders change — see docs/scalability.md.
 */
export const METRICS_TTL_MS = 60_000;

/**
 * Platform-wide numbers for Propanet's own dashboard.
 *
 * Everything is computed in the database — counts, groupBy, aggregate — rather than
 * pulled into memory and reduced. At a thousand orders either approach looks the
 * same; at a million only one of them still returns.
 */
@Injectable()
export class PlatformMetricsService {
  // The promise, not the value: requests that arrive while a computation is in flight
  // share it instead of each starting their own set of full-table scans.
  private cached: { at: number; overview: Promise<PlatformOverview> } | null =
    null;

  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly work: WorkService,
  ) {}

  async overview(): Promise<PlatformOverview> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < METRICS_TTL_MS) {
      return this.cached.overview;
    }

    const overview = this.compute().catch((error: unknown) => {
      // A failed computation must not be served for the next minute.
      this.cached = null;
      throw error;
    });
    this.cached = { at: now, overview };
    return overview;
  }

  /**
   * Three independent groups of aggregates, each in its own transaction, run side by
   * side. They used to share one transaction — one connection, so every query waited
   * for the one before — and at 1M orders and 666k purchase orders the sum passed the
   * 5-second transaction limit under load. Separately, the wall time is the slowest
   * group (the 30-day trend), each group stays far inside the limit, and the figures
   * are read at the same moment to within milliseconds, which a one-minute cache
   * already allows for.
   */
  /**
   * Three independent groups of aggregates, each in its own transaction, run side by
   * side. They used to share one transaction — one connection, so every query waited
   * for the one before — and at 1M orders and 666k purchase orders the sum passed the
   * 5-second transaction limit under load. Separately, the wall time is the slowest
   * group (the 30-day trend), each group stays far inside the limit, and the figures
   * are read at the same moment to within milliseconds, which a one-minute cache
   * already allows for.
   */
  private async compute(): Promise<PlatformOverview> {
    const asOf = new Date().toISOString();
    const since = new Date();
    since.setDate(since.getDate() - TREND_DAYS);

    const [trendRows, commerce, standing] = await Promise.all([
      // Aggregated per day in the database. Fetching every order of the last month
      // and bucketing it here grows with order volume; this returns at most
      // TREND_DAYS + 1 rows whatever the volume.
      this.platformDb.withPlatform(
        (tx) => tx.$queryRaw<DailyRow[]>`
          SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day,
                 count(*)::int AS orders,
                 coalesce(sum("total") FILTER (WHERE "status" <> 'CANCELLED'), 0)::float8 AS value
          FROM "orders"
          WHERE "createdAt" >= ${since}
          GROUP BY 1
        `,
      ),

      this.platformDb.withPlatform(async (tx) => ({
        ordersByStatus: await tx.order.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        // Realised revenue: delivered orders only. Counting submitted orders as
        // revenue would make the number move every time someone fills a basket.
        revenue: await tx.order.aggregate({
          where: { status: OrderStatus.DELIVERED },
          _sum: { total: true, subtotal: true },
        }),
        // Awaiting routing = placed, not yet routed (see the routing queue in
        // PlatformOversightService.listOrders — the two must agree).
        unassigned: await tx.order.count({
          where: { status: OrderStatus.SUBMITTED },
        }),
        // What those deliveries cost Propanet: the delivered purchase orders, one
        // per delivered order. Ex-VAT on both sides, so the difference is margin.
        deliveredCost: await tx.purchaseOrder.aggregate({
          where: { status: PurchaseOrderStatus.DELIVERED },
          _sum: { subtotal: true },
        }),
      })),

      this.platformDb.withPlatform(async (tx) => ({
        businesses: await tx.business.count({
          where: { status: BusinessStatus.ACTIVE },
        }),
        sellers: await tx.business.count({
          where: { status: BusinessStatus.ACTIVE, canSell: true },
        }),
        buyers: await tx.business.count({
          where: { status: BusinessStatus.ACTIVE, canBuy: true },
        }),
        listedProducts: await tx.catalogProduct.count({
          where: { listed: true },
        }),
        outstanding: await tx.invoice.aggregate({
          where: {
            status: { in: [InvoiceStatus.ISSUED, InvoiceStatus.OVERDUE] },
          },
          _sum: { total: true, amountPaid: true },
        }),
        // What Propanet owes suppliers and has not paid yet.
        payables: await tx.supplierPayable.aggregate({
          where: { status: PayableStatus.OPEN },
          _sum: { amount: true, amountPaid: true },
          _count: { _all: true },
        }),
        // Suppliers asking to supply a product, waiting for a decision.
        productRequests: await tx.productRequest.count({
          where: { status: ProductRequestStatus.PENDING },
        }),
        queue: await this.work.counts(tx),
      })),
    ]);

    const { ordersByStatus, revenue, unassigned, deliveredCost } = commerce;
    const issued = standing.outstanding._sum.total ?? 0;
    const paid = standing.outstanding._sum.amountPaid ?? 0;
    const sales = revenue._sum.subtotal ?? 0;
    const cost = deliveredCost._sum.subtotal ?? 0;

    return {
      // When these figures were computed — they may be up to METRICS_TTL_MS old.
      asOf,
      businesses: {
        total: standing.businesses,
        sellers: standing.sellers,
        buyers: standing.buyers,
      },
      catalogue: { listedProducts: standing.listedProducts },
      orders: {
        byStatus: Object.fromEntries(
          ordersByStatus.map((row) => [row.status, row._count._all]),
        ),
        awaitingRouting: unassigned,
      },
      revenue: {
        delivered: round2(revenue._sum.total ?? 0),
        outstanding: round2(issued - paid),
      },
      // Propanet's gross margin on delivered sales: what buyers were charged
      // (ex-VAT) less what the suppliers were paid for the same deliveries.
      margin: {
        deliveredSales: round2(sales),
        deliveredCost: round2(cost),
        delivered: round2(sales - cost),
      },
      payables: {
        open: standing.payables._count._all,
        outstanding: round2(
          (standing.payables._sum.amount ?? 0) -
            (standing.payables._sum.amountPaid ?? 0),
        ),
      },
      productRequests: { pending: standing.productRequests },
      work: standing.queue,
      trend: buildDailyTrend(trendRows, since),
    };
  }
}

export interface PlatformOverview {
  asOf: string;
  businesses: { total: number; sellers: number; buyers: number };
  catalogue: { listedProducts: number };
  orders: { byStatus: Record<string, number>; awaitingRouting: number };
  revenue: { delivered: number; outstanding: number };
  margin: { deliveredSales: number; deliveredCost: number; delivered: number };
  payables: { open: number; outstanding: number };
  productRequests: { pending: number };
  work: { pending: number; failed: number };
  trend: { date: string; orders: number; value: number }[];
}

interface DailyRow {
  day: string;
  orders: number;
  value: number;
}

/**
 * Lay the per-day totals onto every day of the window, including days with no
 * orders — a chart with gaps silently misreads as a chart with zeros in the wrong
 * places. Cancelled orders count as orders but not as value (summed in SQL).
 */
function buildDailyTrend(
  rows: DailyRow[],
  since: Date,
): { date: string; orders: number; value: number }[] {
  const byDay = new Map(rows.map((row) => [row.day, row]));

  const trend: { date: string; orders: number; value: number }[] = [];
  for (let i = 0; i <= TREND_DAYS; i++) {
    const day = new Date(since);
    day.setUTCDate(day.getUTCDate() + i);
    const date = day.toISOString().slice(0, 10);
    const row = byDay.get(date);
    trend.push({
      date,
      orders: row?.orders ?? 0,
      value: round2(row?.value ?? 0),
    });
  }
  return trend;
}
