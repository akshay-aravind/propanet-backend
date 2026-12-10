import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { requireCapability } from '../tenant/capabilities';
import { AuditService } from '../common/audit/audit.service';
import { ReviewOrderDto } from './dto/order-review.dto';

/** What any reader of a review gets. No user id: who wrote it is in the audit log. */
export const REVIEW_FIELDS = {
  rating: true,
  issues: true,
  comment: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.OrderReviewSelect;

/**
 * A buyer's review of a delivered order. One per order; the buyer may revise it.
 *
 * It is the buyer's word to Propanet about Propanet's order. Staff read it, and
 * attribute it to the suppliers that delivered the order; no supplier reads it
 * (there is no supplier policy on the table).
 */
@Injectable()
export class OrderReviewsService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly audit: AuditService,
  ) {}

  async get(orderId: string) {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'buy');
    return this.tenantDb.withTenant(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId, buyerBusinessId: ctx.businessId },
        select: { id: true, review: { select: REVIEW_FIELDS } },
      });
      if (!order) throw new NotFoundException('Order not found');
      return { review: order.review };
    });
  }

  /** Review a delivered order, or revise the review already given. */
  async upsert(orderId: string, dto: ReviewOrderDto) {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'buy');
    const data = {
      rating: dto.rating,
      issues: dto.issues ?? [],
      comment: dto.comment ? dto.comment : null,
    };

    return this.tenantDb.withTenant(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId, buyerBusinessId: ctx.businessId },
        select: { id: true, status: true, review: { select: { id: true } } },
      });
      if (!order) throw new NotFoundException('Order not found');
      if (order.status !== OrderStatus.DELIVERED) {
        throw new ConflictException(
          'An order can be reviewed once it has been delivered.',
        );
      }

      const review = order.review
        ? await tx.orderReview.update({
            where: { orderId },
            data,
            select: REVIEW_FIELDS,
          })
        : await tx.orderReview.create({
            data: {
              ...data,
              orderId,
              buyerBusinessId: ctx.businessId,
              createdByUserId: ctx.userId,
            },
            select: REVIEW_FIELDS,
          });

      await this.audit.logTenantAction(tx, {
        action: order.review ? 'order.review_update' : 'order.review',
        resource: 'order',
        resourceId: orderId,
        after: { rating: data.rating, issues: data.issues },
      });
      return { review };
    });
  }
}
