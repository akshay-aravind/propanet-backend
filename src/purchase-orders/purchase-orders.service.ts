import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, PurchaseOrderStatus } from '@prisma/client';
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
import { lockOrder } from '../orders/order-transitions';
import {
  canTransitionPurchaseOrder,
  needsReason,
} from './purchase-order-lifecycle';
import { applyPurchaseOrderTransition } from './purchase-order-transitions';
import {
  PAYABLE_SUMMARY_FIELDS,
  PO_EVENT_FIELDS,
  PO_FIELDS,
  PO_LINE_FIELDS,
  PurchaseOrderActionFilter,
  toSupplierPurchaseOrder,
} from './purchase-orders.serializer';
import { FulfilmentService } from './fulfilment.service';
import {
  ListPurchaseOrdersQueryDto,
  TransitionPurchaseOrderDto,
  UpdatePurchaseOrderFulfilmentDto,
} from './dto/purchase-order.dto';

const PAGE_SIZES = { default: 20, max: 100 };

/**
 * Purchase orders, from the supplier's side: what Propanet has asked this business
 * to supply, at what cost, delivered where.
 *
 * Every read and write runs in the supplier's own scope, so RLS confines it to its
 * own purchase orders and its own products (whose stock a confirmation commits). The
 * one thing a supplier cannot do in its own scope is move the BUYER's order to match;
 * that step runs as Propanet inside the same transaction (FulfilmentService via
 * PlatformDbService.systemStep), after the supplier's move has been authorised here.
 */
@Injectable()
export class PurchaseOrdersService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly platformDb: PlatformDbService,
    private readonly audit: AuditService,
    private readonly authz: AuthzService,
    private readonly fulfilment: FulfilmentService,
  ) {}

  async list(query: ListPurchaseOrdersQueryDto) {
    const businessId = this.supplier();
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);
    const allowed = await this.actionFilter();

    const where: Prisma.PurchaseOrderWhereInput = {
      businessId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.search ? referenceSearch(query.search, 'PO', 'reference') : {}),
    };

    return this.tenantDb.withTenant(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.purchaseOrder.count({ where, take: COUNT_CAP }),
        tx.purchaseOrder.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: PO_FIELDS,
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
        rows.map((purchaseOrder) => ({
          ...toSupplierPurchaseOrder({ purchaseOrder }, allowed),
          lineCount: lineCount(purchaseOrder.id),
        })),
        { total, page, limit },
      );
    });
  }

  async findOne(id: string) {
    const businessId = this.supplier();
    const allowed = await this.actionFilter();

    return this.tenantDb.withTenant(async (tx) => {
      const row = await tx.purchaseOrder.findFirst({
        where: { id, businessId },
        select: {
          ...PO_FIELDS,
          lines: { select: PO_LINE_FIELDS, orderBy: { id: 'asc' } },
          events: { select: PO_EVENT_FIELDS, orderBy: { createdAt: 'asc' } },
          payable: { select: PAYABLE_SUMMARY_FIELDS },
        },
      });
      if (!row) throw new NotFoundException('Purchase order not found');
      const { lines, events, payable, ...purchaseOrder } = row;
      return toSupplierPurchaseOrder(
        { purchaseOrder, lines, events, payable },
        allowed,
      );
    });
  }

  /**
   * Move a purchase order along: confirm (commits stock), pack, dispatch, deliver —
   * or decline, with a reason, before confirming.
   */
  async transition(id: string, dto: TransitionPurchaseOrderDto) {
    const ctx = this.context.getRequired();
    const businessId = this.supplier();
    const allowed = await this.actionFilter();

    if (dto.status === PurchaseOrderStatus.CANCELLED) {
      throw new BadRequestException(
        'A purchase order is cancelled by Propanet. Decline it if you cannot fulfil it.',
      );
    }
    await this.authz.assert('order.fulfil');

    return this.tenantDb.withTenant(async (tx) => {
      const po = await tx.purchaseOrder.findFirst({
        where: { id, businessId },
        select: PO_FIELDS,
      });
      if (!po) throw new NotFoundException('Purchase order not found');

      // Lost a race: another supplier sent the same share confirmed it first.
      if (
        po.competitionId &&
        po.status === PurchaseOrderStatus.CANCELLED &&
        dto.status === PurchaseOrderStatus.CONFIRMED
      ) {
        throw new ConflictException(
          'Another supplier confirmed this order first, so it is no longer needed.',
        );
      }
      if (!canTransitionPurchaseOrder(po.status, dto.status, 'supplier')) {
        throw new ForbiddenException(
          `A purchase order that is ${po.status} cannot be moved to ${dto.status}.`,
        );
      }
      if (needsReason(dto.status) && !dto.reason?.trim()) {
        throw new BadRequestException('A reason is required to decline');
      }

      // The order before the purchase order, as on every path that touches both.
      await this.platformDb.systemStep(tx, () => lockOrder(tx, po.orderId));

      // Another supplier in the same race may have confirmed while this request
      // waited on the lock: its confirmation cancelled this purchase order.
      if (po.competitionId) {
        const now = await tx.purchaseOrder.findUniqueOrThrow({
          where: { id: po.id },
          select: { status: true },
        });
        if (
          now.status === PurchaseOrderStatus.CANCELLED &&
          po.status !== PurchaseOrderStatus.CANCELLED
        ) {
          throw new ConflictException(
            'Another supplier confirmed this order first, so it is no longer needed.',
          );
        }
      }

      const { updated, touchedCatalogProductIds } =
        await applyPurchaseOrderTransition(tx, {
          po,
          to: dto.status,
          actorType: 'user',
          actorId: ctx.userId,
          note: dto.note,
          reason: dto.reason,
        });

      await this.audit.logTenantAction(tx, {
        action: `purchase_order.${dto.status.toLowerCase()}`,
        resource: 'purchase_order',
        resourceId: po.id,
        before: { status: po.status },
        after: {
          status: updated.status,
          ...(dto.reason ? { reason: dto.reason } : {}),
        },
      });

      await this.platformDb.systemStep(tx, () =>
        this.fulfilment.afterPurchaseOrderMove(tx, {
          before: po,
          to: dto.status,
          touchedCatalogProductIds,
          actorType: 'system',
          actorId: SYSTEM_ACTOR_ID,
        }),
      );

      return toSupplierPurchaseOrder({ purchaseOrder: updated }, allowed);
    });
  }

  /** The supplier's private working notes — picking, carrier, tracking. */
  async updateFulfilment(id: string, dto: UpdatePurchaseOrderFulfilmentDto) {
    const businessId = this.supplier();

    return this.tenantDb.withTenant(async (tx) => {
      const po = await tx.purchaseOrder.findFirst({
        where: { id, businessId },
        select: { id: true, status: true },
      });
      if (!po) throw new NotFoundException('Purchase order not found');
      if (
        po.status === PurchaseOrderStatus.CANCELLED ||
        po.status === PurchaseOrderStatus.DECLINED
      ) {
        throw new BadRequestException(
          'This purchase order is closed and can no longer be updated',
        );
      }

      const updated = await tx.purchaseOrder.update({
        where: { id },
        data: {
          ...(dto.pickingNote !== undefined
            ? { pickingNote: dto.pickingNote }
            : {}),
          ...(dto.carrier !== undefined ? { carrier: dto.carrier } : {}),
          ...(dto.trackingRef !== undefined
            ? { trackingRef: dto.trackingRef }
            : {}),
        },
        select: {
          id: true,
          pickingNote: true,
          carrier: true,
          trackingRef: true,
          updatedAt: true,
        },
      });

      await this.audit.logTenantAction(tx, {
        action: 'purchase_order.fulfilment_update',
        resource: 'purchase_order',
        resourceId: id,
        after: { ...dto },
      });
      return updated;
    });
  }

  /** The caller's business, once confirmed to be one that sells. */
  private supplier(): string {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'sell');
    return ctx.businessId;
  }

  /** The moves this PERSON may request (resolved before a transaction opens). */
  private async actionFilter(): Promise<PurchaseOrderActionFilter> {
    const grant = await this.authz.getGrant();
    return () => can(grant, 'order.fulfil');
  }
}
