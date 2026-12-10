import { Injectable, NotFoundException } from '@nestjs/common';
import {
  InvoiceStatus,
  OrderStatus,
  PayableStatus,
  Prisma,
  PurchaseOrderStatus,
} from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { round2 } from '../common/money';

/**
 * The days on a business's activity page are UAE days. The UAE keeps UTC+4 all year
 * (no daylight saving), so a fixed offset is exact, and the SQL buckets use the
 * same zone by name.
 */
export const ACTIVITY_TIME_ZONE = 'Asia/Dubai';
const ZONE_OFFSET_MS = 4 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const TREND_DAYS = 30;
const HISTORY_DAYS = 90;
/** A purchase order not confirmed this long after it was issued is "slow to confirm". */
const CONFIRM_WITHIN_HOURS = 24;
/** A review at or below this rating is a poor one. */
const POOR_RATING = 2;
/** Bounds on the rows read to find late purchase orders: a staff page, not a report. */
const LATE_SCAN_LIMIT = 500;

const ACTIVE_ORDER: OrderStatus[] = [
  OrderStatus.SUBMITTED,
  OrderStatus.ASSIGNED,
  OrderStatus.CONFIRMED,
  OrderStatus.PACKED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
];
const OPEN_ORDER: OrderStatus[] = [
  OrderStatus.SUBMITTED,
  OrderStatus.ASSIGNED,
  OrderStatus.CONFIRMED,
  OrderStatus.PACKED,
  OrderStatus.OUT_FOR_DELIVERY,
];
const ACTIVE_PO: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.ISSUED,
  PurchaseOrderStatus.CONFIRMED,
  PurchaseOrderStatus.PACKED,
  PurchaseOrderStatus.OUT_FOR_DELIVERY,
  PurchaseOrderStatus.DELIVERED,
];
const OPEN_PO: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.ISSUED,
  PurchaseOrderStatus.CONFIRMED,
  PurchaseOrderStatus.PACKED,
  PurchaseOrderStatus.OUT_FOR_DELIVERY,
];

export interface DailyPoint {
  date: string; // YYYY-MM-DD, UAE
  count: number;
  value: number;
}

/**
 * What a business has been doing, for Propanet staff on its business page: as a
 * buyer (orders, spend, invoices, its basket and saved list, the reviews it wrote)
 * and as a seller (purchase orders, sales, payables, what went wrong, and the
 * reviews of the orders it delivered).
 *
 * Staff-only by construction: it reads both sides through `withPlatform`, names
 * suppliers and costs, and attributes buyers' reviews to suppliers. Nothing here is
 * ever served to a tenant.
 */
@Injectable()
export class BusinessActivityService {
  constructor(private readonly platformDb: PlatformDbService) {}

  // ── Buying ─────────────────────────────────────────────────────────────────

  async buying(businessId: string) {
    const now = new Date();
    const today = startOfUaeDay(now);
    const trendFrom = new Date(today.getTime() - (TREND_DAYS - 1) * DAY_MS);
    const previousFrom = new Date(trendFrom.getTime() - TREND_DAYS * DAY_MS);
    const historyFrom = new Date(today.getTime() - HISTORY_DAYS * DAY_MS);

    return this.platformDb.withPlatform(async (tx) => {
      await this.requireBusiness(tx, businessId);
      const mine: Prisma.OrderWhereInput = { buyerBusinessId: businessId };
      const active: Prisma.OrderWhereInput = {
        ...mine,
        status: { in: ACTIVE_ORDER },
      };

      const [
        allTime,
        lastThirty,
        previousThirty,
        todays,
        openByStatus,
        lastOrder,
        daily,
        recent,
        topLines,
        outstanding,
        overdue,
        paidRecently,
        openInvoices,
        recentInvoices,
        basket,
        saved,
        reviewStats,
        recentReviews,
      ] = await Promise.all([
        tx.order.aggregate({
          where: active,
          _sum: { total: true },
          _count: { _all: true },
        }),
        tx.order.aggregate({
          where: { ...active, createdAt: { gte: trendFrom } },
          _sum: { total: true },
          _count: { _all: true },
        }),
        tx.order.aggregate({
          where: { ...active, createdAt: { gte: previousFrom, lt: trendFrom } },
          _sum: { total: true },
        }),
        tx.order.aggregate({
          where: { ...active, createdAt: { gte: today } },
          _sum: { total: true },
          _count: { _all: true },
        }),
        tx.order.groupBy({
          where: { ...mine, status: { in: OPEN_ORDER } },
          by: ['status'],
          _count: { _all: true },
        }),
        tx.order.findFirst({
          where: active,
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        }),
        tx.$queryRaw<{ day: string; n: number; value: number }[]>`
          SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${ACTIVITY_TIME_ZONE}, 'YYYY-MM-DD') AS day,
                 count(*)::int AS n,
                 coalesce(sum("total"), 0)::float8 AS value
          FROM "orders"
          WHERE "buyer_business_id" = ${businessId}
            AND "createdAt" >= ${trendFrom}
            AND "status"::text NOT IN ('DRAFT', 'CANCELLED')
          GROUP BY 1`,
        tx.order.findMany({
          where: { ...mine, status: { not: OrderStatus.DRAFT } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 8,
          select: {
            id: true,
            reference: true,
            status: true,
            paymentStatus: true,
            total: true,
            createdAt: true,
            deliveredAt: true,
            expectedDeliveryAt: true,
            review: { select: { rating: true } },
            _count: { select: { lines: true } },
          },
        }),
        tx.orderLine.groupBy({
          where: { order: { ...active, createdAt: { gte: historyFrom } } },
          by: ['catalogProductId', 'name'],
          _sum: { quantity: true, lineTotal: true },
          _count: { _all: true },
          orderBy: { _sum: { lineTotal: 'desc' } },
          take: 6,
        }),
        tx.invoice.aggregate({
          where: {
            buyerBusinessId: businessId,
            status: { in: [InvoiceStatus.ISSUED, InvoiceStatus.OVERDUE] },
          },
          _sum: { total: true, amountPaid: true },
          _count: { _all: true },
        }),
        tx.invoice.aggregate({
          where: {
            buyerBusinessId: businessId,
            OR: [
              { status: InvoiceStatus.OVERDUE },
              { status: InvoiceStatus.ISSUED, dueDate: { lt: now } },
            ],
          },
          _sum: { total: true, amountPaid: true },
          _count: { _all: true },
        }),
        tx.invoice.aggregate({
          where: {
            buyerBusinessId: businessId,
            status: InvoiceStatus.PAID,
            paidAt: { gte: trendFrom },
          },
          _sum: { total: true },
        }),
        // Unpaid first, soonest due first; then the newest settled ones.
        tx.invoice.findMany({
          where: {
            buyerBusinessId: businessId,
            status: { in: [InvoiceStatus.ISSUED, InvoiceStatus.OVERDUE] },
          },
          orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
          take: RECENT_INVOICES,
          select: INVOICE_SUMMARY,
        }),
        tx.invoice.findMany({
          where: {
            buyerBusinessId: businessId,
            status: { in: [InvoiceStatus.PAID, InvoiceStatus.VOID] },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: RECENT_INVOICES,
          select: {
            id: true,
            number: true,
            status: true,
            total: true,
            amountPaid: true,
            dueDate: true,
            issuedAt: true,
            order: { select: { id: true, reference: true } },
          },
        }),
        tx.cartItem.findMany({
          where: { businessId },
          orderBy: { updatedAt: 'desc' },
          take: 50,
          select: {
            quantity: true,
            updatedAt: true,
            catalogProduct: {
              select: CATALOGUE_SUMMARY,
            },
          },
        }),
        tx.procurementListItem.findMany({
          where: { businessId },
          orderBy: { createdAt: 'desc' },
          take: 12,
          select: {
            createdAt: true,
            catalogProduct: { select: CATALOGUE_SUMMARY },
          },
        }),
        tx.orderReview.aggregate({
          where: { buyerBusinessId: businessId },
          _avg: { rating: true },
          _count: { _all: true },
        }),
        tx.orderReview.findMany({
          where: { buyerBusinessId: businessId },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: {
            rating: true,
            issues: true,
            comment: true,
            createdAt: true,
            order: { select: { id: true, reference: true } },
          },
        }),
      ]);

      const [savedCount, savedOrdered] = await Promise.all([
        tx.procurementListItem.count({ where: { businessId } }),
        saved.length > 0
          ? tx.orderLine.groupBy({
              where: {
                catalogProductId: {
                  in: saved.map((item) => item.catalogProduct.id),
                },
                order: { ...active, createdAt: { gte: historyFrom } },
              },
              by: ['catalogProductId'],
              _sum: { quantity: true },
            })
          : Promise.resolve([]),
      ]);
      const orderedQty = new Map<string | null, number>(
        savedOrdered.map(
          (row: {
            catalogProductId: string | null;
            _sum: { quantity: number | null };
          }) => [row.catalogProductId, row._sum.quantity ?? 0] as const,
        ),
      );
      const inBasket = new Set(basket.map((item) => item.catalogProduct.id));
      const lowReviews = await tx.orderReview.count({
        where: { buyerBusinessId: businessId, rating: { lte: POOR_RATING } },
      });

      const basketLines = basket.map((item) => ({
        product: item.catalogProduct,
        quantity: item.quantity,
        lineValue: round2(item.catalogProduct.price * item.quantity),
        updatedAt: item.updatedAt,
      }));

      return {
        timeZone: ACTIVITY_TIME_ZONE,
        asOf: now,
        totals: {
          orders: allTime._count._all,
          spend: round2(allTime._sum.total ?? 0),
          averageOrder:
            allTime._count._all > 0
              ? round2((allTime._sum.total ?? 0) / allTime._count._all)
              : 0,
          ordersToday: todays._count._all,
          spendToday: round2(todays._sum.total ?? 0),
          orders30d: lastThirty._count._all,
          spend30d: round2(lastThirty._sum.total ?? 0),
          spendPrevious30d: round2(previousThirty._sum.total ?? 0),
          openOrders: openByStatus.reduce((n, row) => n + row._count._all, 0),
          lastOrderAt: lastOrder?.createdAt ?? null,
        },
        openByStatus: Object.fromEntries(
          openByStatus.map((row) => [row.status, row._count._all]),
        ),
        daily: fillDays(trendFrom, daily),
        recentOrders: recent.map(({ _count, review, ...order }) => ({
          ...order,
          lineCount: _count.lines,
          rating: review?.rating ?? null,
        })),
        topProducts: topLines.map((line) => ({
          catalogProductId: line.catalogProductId,
          name: line.name,
          quantity: line._sum.quantity ?? 0,
          value: round2(line._sum.lineTotal ?? 0),
          orders: line._count._all,
        })),
        invoices: {
          openCount: outstanding._count._all,
          outstanding: round2(
            (outstanding._sum.total ?? 0) - (outstanding._sum.amountPaid ?? 0),
          ),
          overdueCount: overdue._count._all,
          overdue: round2(
            (overdue._sum.total ?? 0) - (overdue._sum.amountPaid ?? 0),
          ),
          paid30d: round2(paidRecently._sum.total ?? 0),
          recent: [...openInvoices, ...recentInvoices].slice(
            0,
            RECENT_INVOICES,
          ),
        },
        basket: {
          lines: basketLines,
          units: basketLines.reduce((n, line) => n + line.quantity, 0),
          value: round2(basketLines.reduce((n, l) => n + l.lineValue, 0)),
          updatedAt: basketLines[0]?.updatedAt ?? null,
        },
        list: {
          count: savedCount,
          items: saved.map((item) => ({
            product: item.catalogProduct,
            addedAt: item.createdAt,
            ordered90d: orderedQty.get(item.catalogProduct.id) ?? 0,
            inBasket: inBasket.has(item.catalogProduct.id),
          })),
        },
        reviews: {
          count: reviewStats._count._all,
          average:
            reviewStats._avg.rating !== null
              ? Math.round(reviewStats._avg.rating * 10) / 10
              : null,
          poor: lowReviews,
          recent: recentReviews,
        },
      };
    });
  }

  // ── Selling ────────────────────────────────────────────────────────────────

  async selling(businessId: string) {
    const now = new Date();
    const today = startOfUaeDay(now);
    const trendFrom = new Date(today.getTime() - (TREND_DAYS - 1) * DAY_MS);
    const previousFrom = new Date(trendFrom.getTime() - TREND_DAYS * DAY_MS);
    const historyFrom = new Date(today.getTime() - HISTORY_DAYS * DAY_MS);
    const confirmBy = new Date(
      now.getTime() - CONFIRM_WITHIN_HOURS * 60 * 60 * 1000,
    );

    return this.platformDb.withPlatform(async (tx) => {
      await this.requireBusiness(tx, businessId);
      const mine: Prisma.PurchaseOrderWhereInput = { businessId };
      const active: Prisma.PurchaseOrderWhereInput = {
        ...mine,
        status: { in: ACTIVE_PO },
      };

      const [
        allTime,
        lastThirty,
        previousThirty,
        todays,
        openByStatus,
        daily,
        recent,
        topLines,
        owed,
        overdue,
        paidRecently,
        recentPayables,
        declinedCount,
        delivered90d,
        declined,
        unconfirmed,
        openForLateness,
        deliveredForLateness,
        products,
      ] = await Promise.all([
        tx.purchaseOrder.aggregate({
          where: active,
          _sum: { total: true },
          _count: { _all: true },
        }),
        tx.purchaseOrder.aggregate({
          where: { ...active, issuedAt: { gte: trendFrom } },
          _sum: { total: true },
          _count: { _all: true },
        }),
        tx.purchaseOrder.aggregate({
          where: { ...active, issuedAt: { gte: previousFrom, lt: trendFrom } },
          _sum: { total: true },
        }),
        tx.purchaseOrder.aggregate({
          where: { ...active, issuedAt: { gte: today } },
          _sum: { total: true },
          _count: { _all: true },
        }),
        tx.purchaseOrder.groupBy({
          where: { ...mine, status: { in: OPEN_PO } },
          by: ['status'],
          _count: { _all: true },
        }),
        tx.$queryRaw<{ day: string; n: number; value: number }[]>`
          SELECT to_char(("issued_at" AT TIME ZONE 'UTC') AT TIME ZONE ${ACTIVITY_TIME_ZONE}, 'YYYY-MM-DD') AS day,
                 count(*)::int AS n,
                 coalesce(sum("total"), 0)::float8 AS value
          FROM "purchase_orders"
          WHERE "business_id" = ${businessId}
            AND "issued_at" >= ${trendFrom}
            AND "status"::text NOT IN ('DECLINED', 'CANCELLED')
          GROUP BY 1`,
        tx.purchaseOrder.findMany({
          where: mine,
          orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
          take: 8,
          select: {
            id: true,
            reference: true,
            status: true,
            total: true,
            issuedAt: true,
            confirmedAt: true,
            deliveredAt: true,
            competitionId: true,
            order: { select: { id: true, reference: true } },
            _count: { select: { lines: true } },
          },
        }),
        tx.purchaseOrderLine.groupBy({
          where: {
            purchaseOrder: { ...active, issuedAt: { gte: historyFrom } },
          },
          by: ['productId', 'name', 'sku'],
          _sum: { quantity: true, lineTotal: true },
          _count: { _all: true },
          orderBy: { _sum: { lineTotal: 'desc' } },
          take: 6,
        }),
        tx.supplierPayable.aggregate({
          where: { businessId, status: PayableStatus.OPEN },
          _sum: { amount: true, amountPaid: true },
          _count: { _all: true },
        }),
        tx.supplierPayable.aggregate({
          where: {
            businessId,
            status: PayableStatus.OPEN,
            dueDate: { lt: now },
          },
          _sum: { amount: true, amountPaid: true },
          _count: { _all: true },
        }),
        tx.supplierPayable.aggregate({
          where: {
            businessId,
            status: PayableStatus.PAID,
            paidAt: { gte: trendFrom },
          },
          _sum: { amount: true },
        }),
        tx.supplierPayable.findMany({
          where: { businessId },
          // OPEN is declared before PAID and VOID, so what is owed comes first,
          // soonest due first.
          orderBy: [{ status: 'asc' }, { dueDate: 'asc' }, { id: 'desc' }],
          take: 6,
          select: {
            id: true,
            reference: true,
            status: true,
            amount: true,
            amountPaid: true,
            dueDate: true,
            supplierInvoiceRef: true,
            createdAt: true,
            purchaseOrder: { select: { id: true, reference: true } },
          },
        }),
        tx.purchaseOrder.count({
          where: {
            ...mine,
            status: PurchaseOrderStatus.DECLINED,
            declinedAt: { gte: historyFrom },
          },
        }),
        tx.purchaseOrder.count({
          where: {
            ...mine,
            status: PurchaseOrderStatus.DELIVERED,
            deliveredAt: { gte: historyFrom },
          },
        }),
        tx.purchaseOrder.findMany({
          where: {
            ...mine,
            status: PurchaseOrderStatus.DECLINED,
            declinedAt: { gte: historyFrom },
          },
          orderBy: { declinedAt: 'desc' },
          take: 10,
          select: {
            ...ISSUE_PO_FIELDS,
            declinedAt: true,
            closeReason: true,
          },
        }),
        tx.purchaseOrder.findMany({
          where: {
            ...mine,
            status: PurchaseOrderStatus.ISSUED,
            issuedAt: { lt: confirmBy },
          },
          orderBy: { issuedAt: 'asc' },
          take: 10,
          select: ISSUE_PO_FIELDS,
        }),
        // Lateness needs the order's date and the offers' lead times, so it is
        // judged here rather than in SQL, over a bounded window.
        tx.purchaseOrder.findMany({
          where: {
            ...mine,
            status: {
              in: [
                PurchaseOrderStatus.CONFIRMED,
                PurchaseOrderStatus.PACKED,
                PurchaseOrderStatus.OUT_FOR_DELIVERY,
              ],
            },
          },
          orderBy: { issuedAt: 'asc' },
          take: LATE_SCAN_LIMIT,
          select: LATENESS_FIELDS,
        }),
        tx.purchaseOrder.findMany({
          where: {
            ...mine,
            status: PurchaseOrderStatus.DELIVERED,
            deliveredAt: { gte: historyFrom },
          },
          orderBy: { deliveredAt: 'desc' },
          take: LATE_SCAN_LIMIT,
          select: LATENESS_FIELDS,
        }),
        tx.product.groupBy({
          where: { businessId },
          by: ['status'],
          _count: { _all: true },
        }),
      ]);

      // ── what went wrong ──
      const lateOpen = openForLateness
        .map((po) => ({ po, due: dueDate(po) }))
        .filter(({ due }) => due !== null && due < now);
      const deliveredLate = deliveredForLateness
        .map((po) => ({ po, due: dueDate(po) }))
        .filter(
          ({ po, due }) =>
            due !== null && po.deliveredAt !== null && po.deliveredAt > due,
        );
      const judged = deliveredForLateness.filter((po) => dueDate(po) !== null);

      // ── what buyers said about the orders it delivered ──
      const reviewWhere: Prisma.OrderReviewWhereInput = {
        order: {
          purchaseOrders: {
            some: { businessId, status: PurchaseOrderStatus.DELIVERED },
          },
        },
      };
      const [reviewStats, poorCount, recentReviews, issueRows] =
        await Promise.all([
          tx.orderReview.aggregate({
            where: reviewWhere,
            _avg: { rating: true },
            _count: { _all: true },
          }),
          tx.orderReview.count({
            where: { ...reviewWhere, rating: { lte: POOR_RATING } },
          }),
          tx.orderReview.findMany({
            where: reviewWhere,
            orderBy: [{ rating: 'asc' }, { createdAt: 'desc' }],
            take: 6,
            select: {
              rating: true,
              issues: true,
              comment: true,
              createdAt: true,
              order: {
                select: {
                  id: true,
                  reference: true,
                  buyerBusiness: { select: { id: true, name: true } },
                  purchaseOrders: {
                    where: { status: PurchaseOrderStatus.DELIVERED },
                    select: { id: true, reference: true, businessId: true },
                  },
                },
              },
            },
          }),
          tx.orderReview.findMany({
            where: { ...reviewWhere, issues: { isEmpty: false } },
            take: LATE_SCAN_LIMIT,
            select: { issues: true },
          }),
        ]);
      const issueCounts: Record<string, number> = {};
      for (const row of issueRows) {
        for (const issue of row.issues) {
          issueCounts[issue] = (issueCounts[issue] ?? 0) + 1;
        }
      }

      const openCount = openByStatus.reduce((n, r) => n + r._count._all, 0);
      return {
        timeZone: ACTIVITY_TIME_ZONE,
        asOf: now,
        totals: {
          purchaseOrders: allTime._count._all,
          sales: round2(allTime._sum.total ?? 0),
          purchaseOrdersToday: todays._count._all,
          salesToday: round2(todays._sum.total ?? 0),
          purchaseOrders30d: lastThirty._count._all,
          sales30d: round2(lastThirty._sum.total ?? 0),
          salesPrevious30d: round2(previousThirty._sum.total ?? 0),
          openPurchaseOrders: openCount,
        },
        openByStatus: Object.fromEntries(
          openByStatus.map((row) => [row.status, row._count._all]),
        ),
        products: Object.fromEntries(
          products.map((row) => [row.status, row._count._all]),
        ),
        daily: fillDays(trendFrom, daily),
        recentPurchaseOrders: recent.map(({ _count, ...po }) => ({
          ...po,
          lineCount: _count.lines,
        })),
        topProducts: topLines.map((line) => ({
          offerId: line.productId,
          name: line.name,
          sku: line.sku,
          quantity: line._sum.quantity ?? 0,
          value: round2(line._sum.lineTotal ?? 0),
          purchaseOrders: line._count._all,
        })),
        payables: {
          openCount: owed._count._all,
          owed: round2((owed._sum.amount ?? 0) - (owed._sum.amountPaid ?? 0)),
          overdueCount: overdue._count._all,
          overdue: round2(
            (overdue._sum.amount ?? 0) - (overdue._sum.amountPaid ?? 0),
          ),
          paid30d: round2(paidRecently._sum.amount ?? 0),
          recent: recentPayables,
        },
        performance: {
          windowDays: HISTORY_DAYS,
          delivered: delivered90d,
          declined: declinedCount,
          // Of the purchase orders it finished one way or the other, the share it
          // delivered. Null until it has finished any.
          fulfilmentRate:
            delivered90d + declinedCount > 0
              ? Math.round(
                  (delivered90d / (delivered90d + declinedCount)) * 100,
                )
              : null,
          // Of the deliveries with a date to meet, the share delivered by it.
          onTimeRate:
            judged.length > 0
              ? Math.round(
                  ((judged.length - deliveredLate.length) / judged.length) *
                    100,
                )
              : null,
          averageConfirmHours: averageHours(
            [...deliveredForLateness, ...openForLateness]
              .filter((po) => po.confirmedAt !== null)
              .map((po) => po.confirmedAt!.getTime() - po.issuedAt.getTime()),
          ),
        },
        issues: {
          declined: declined.map((po) => ({
            ...issueRow(po),
            at: po.declinedAt,
            reason: po.closeReason,
          })),
          slowToConfirm: unconfirmed.map((po) => ({
            ...issueRow(po),
            at: po.issuedAt,
          })),
          late: lateOpen.slice(0, 10).map(({ po, due }) => ({
            ...issueRow(po),
            status: po.status,
            due,
            // The last UAE day it could arrive on time (due is the instant after it).
            dueDay: uaeDay(new Date(due!.getTime() - 1)),
          })),
          lateCount: lateOpen.length,
          deliveredLate: deliveredLate.length,
        },
        reviews: {
          count: reviewStats._count._all,
          average:
            reviewStats._avg.rating !== null
              ? Math.round(reviewStats._avg.rating * 10) / 10
              : null,
          poor: poorCount,
          issueCounts,
          // Worst first: what staff need to act on.
          recent: recentReviews.map(({ order, ...review }) => ({
            ...review,
            order: {
              id: order.id,
              reference: order.reference,
              buyer: order.buyerBusiness,
            },
            purchaseOrder:
              order.purchaseOrders.find((po) => po.businessId === businessId) ??
              null,
            // The review is of the whole order; others may have delivered part of it.
            otherSuppliers: order.purchaseOrders.filter(
              (po) => po.businessId !== businessId,
            ).length,
          })),
        },
      };
    });
  }

  private async requireBusiness(tx: Prisma.TransactionClient, id: string) {
    const found = await tx.business.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!found) throw new NotFoundException('Business not found');
  }
}

const RECENT_INVOICES = 6;

const INVOICE_SUMMARY = {
  id: true,
  number: true,
  status: true,
  total: true,
  amountPaid: true,
  dueDate: true,
  issuedAt: true,
  order: { select: { id: true, reference: true } },
} satisfies Prisma.InvoiceSelect;

const CATALOGUE_SUMMARY = {
  id: true,
  name: true,
  sku: true,
  category: true,
  unit: true,
  images: true,
  price: true,
  status: true,
} satisfies Prisma.CatalogProductSelect;

const ISSUE_PO_FIELDS = {
  id: true,
  reference: true,
  total: true,
  issuedAt: true,
  order: { select: { id: true, reference: true } },
} satisfies Prisma.PurchaseOrderSelect;

const LATENESS_FIELDS = {
  ...ISSUE_PO_FIELDS,
  status: true,
  confirmedAt: true,
  deliveredAt: true,
  order: { select: { id: true, reference: true, expectedDeliveryAt: true } },
  lines: { select: { product: { select: { leadTimeDays: true } } } },
} satisfies Prisma.PurchaseOrderSelect;

type LatenessRow = Prisma.PurchaseOrderGetPayload<{
  select: typeof LATENESS_FIELDS;
}>;

/**
 * When a purchase order should have arrived: the date the buyer asked for, or else
 * its issue date plus the longest lead time among its products. Null when neither
 * is known — such a purchase order is never called late.
 */
export function dueDate(po: LatenessRow): Date | null {
  if (po.order.expectedDeliveryAt) return po.order.expectedDeliveryAt;
  const lead = Math.max(
    -1,
    ...po.lines.map((line) => line.product?.leadTimeDays ?? -1),
  );
  if (lead < 0) return null;
  // A lead time of N days means by the end of the Nth UAE day after issue.
  return new Date(startOfUaeDay(po.issuedAt).getTime() + (lead + 1) * DAY_MS);
}

function issueRow(po: {
  id: string;
  reference: string;
  total: number;
  issuedAt: Date;
  order: { id: string; reference: string };
}) {
  return {
    id: po.id,
    reference: po.reference,
    total: po.total,
    issuedAt: po.issuedAt,
    order: { id: po.order.id, reference: po.order.reference },
  };
}

/** Midnight of `at`'s UAE day, as an instant. */
export function startOfUaeDay(at: Date): Date {
  const local = at.getTime() + ZONE_OFFSET_MS;
  return new Date(Math.floor(local / DAY_MS) * DAY_MS - ZONE_OFFSET_MS);
}

/** Every UAE day from `from` to today, with zeros where nothing happened. */
export function fillDays(
  from: Date,
  rows: { day: string; n: number; value: number }[],
): DailyPoint[] {
  const byDay = new Map(rows.map((row) => [row.day, row]));
  return Array.from({ length: TREND_DAYS }, (_, i) => {
    const date = new Date(from.getTime() + i * DAY_MS + ZONE_OFFSET_MS)
      .toISOString()
      .slice(0, 10);
    const row = byDay.get(date);
    return {
      date,
      count: row ? Number(row.n) : 0,
      value: row ? round2(Number(row.value)) : 0,
    };
  });
}

function averageHours(durationsMs: number[]): number | null {
  if (durationsMs.length === 0) return null;
  const mean = durationsMs.reduce((a, b) => a + b, 0) / durationsMs.length;
  return Math.round((mean / (60 * 60 * 1000)) * 10) / 10;
}

/** The UAE calendar day of an instant, as YYYY-MM-DD. */
export function uaeDay(at: Date): string {
  return new Date(at.getTime() + ZONE_OFFSET_MS).toISOString().slice(0, 10);
}
