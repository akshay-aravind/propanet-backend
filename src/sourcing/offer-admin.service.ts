import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CatalogProductStatus, Prisma, ProductStatus } from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { isUniqueViolation } from '../common/prisma-errors';
import { isListed } from '../products/listing';
import { refreshAvailability } from './sourcing';
import { CatalogAdminService } from './catalog-admin.service';
import { AssignOfferDto, BlockOfferDto } from './dto/offer-admin.dto';

const OFFER_RESULT = {
  id: true,
  businessId: true,
  name: true,
  sku: true,
  price: true,
  stock: true,
  status: true,
  listed: true,
  blockedAt: true,
  blockedReason: true,
  catalogProductId: true,
} satisfies Prisma.ProductSelect;

/**
 * Propanet's hand on its suppliers' offers: blocking one (it stops being sourced,
 * whatever the supplier does, until unblocked) and assigning a catalogue product to
 * a seller directly.
 *
 * Neither edits the supplier's terms — its price, stock and code stay its own (a
 * correction there goes through a support grant). Blocking is Propanet's decision on
 * its own sourcing, like `listed` (CLAUDE.md rule 8); assigning creates the offer
 * the way approving a product request does (`platform_assign`). Both are audited in
 * the supplier's feed, and the catalogue's availability follows in the same
 * transaction.
 */
@Injectable()
export class OfferAdminService {
  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
    private readonly catalog: CatalogAdminService,
  ) {}

  async block(id: string, dto: BlockOfferDto) {
    const { employeeId } = this.context.getRequired();
    return this.platformDb.withPlatform(async (tx) => {
      const offer = await this.load(tx, id);
      if (offer.blockedAt) {
        throw new ConflictException('This product is already blocked.');
      }
      const updated = await tx.product.update({
        where: { id },
        data: {
          blockedAt: new Date(),
          blockedReason: dto.reason,
          blockedBy: employeeId,
          listed: false,
        },
        select: OFFER_RESULT,
      });
      await refreshAvailability(tx, [offer.catalogProductId]);
      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: offer.businessId,
        action: 'product.block',
        resource: 'product',
        resourceId: id,
        before: { listed: offer.listed },
        after: { blocked: true, reason: dto.reason },
      });
      return updated;
    });
  }

  async unblock(id: string) {
    const { employeeId } = this.context.getRequired();
    return this.platformDb.withPlatform(async (tx) => {
      const offer = await this.load(tx, id);
      if (!offer.blockedAt) {
        throw new ConflictException('This product is not blocked.');
      }
      const business = await tx.business.findUniqueOrThrow({
        where: { id: offer.businessId },
        select: { status: true, canSell: true },
      });
      // Back to whatever the supplier's own choices make it.
      const updated = await tx.product.update({
        where: { id },
        data: {
          blockedAt: null,
          blockedReason: null,
          blockedBy: null,
          listed: isListed({
            status: offer.status,
            businessStatus: business.status,
            businessCanSell: business.canSell,
            validUntil: offer.validUntil,
          }),
        },
        select: OFFER_RESULT,
      });
      await refreshAvailability(tx, [offer.catalogProductId]);
      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: offer.businessId,
        action: 'product.unblock',
        resource: 'product',
        resourceId: id,
        before: { blocked: true, reason: offer.blockedReason },
        after: { blocked: false, listed: updated.listed },
      });
      return updated;
    });
  }

  /**
   * Assign a catalogue product to a seller on agreed terms: the seller's offer is
   * created, offered, and priced by the product's own method in one transaction.
   */
  async assign(dto: AssignOfferDto) {
    const { employeeId } = this.context.getRequired();
    try {
      return await this.platformDb.withPlatform(async (tx) => {
        const [business, product] = await Promise.all([
          tx.business.findUnique({
            where: { id: dto.businessId },
            select: { id: true, status: true, canSell: true },
          }),
          tx.catalogProduct.findUnique({
            where: { id: dto.catalogProductId },
            select: {
              id: true,
              name: true,
              category: true,
              unit: true,
              description: true,
              status: true,
            },
          }),
        ]);
        if (!business) throw new NotFoundException('Business not found');
        if (!product)
          throw new NotFoundException('Catalogue product not found');
        if (!business.canSell) {
          throw new BadRequestException(
            'This business is not set up to sell. Allow it to sell first.',
          );
        }
        if (product.status === CatalogProductStatus.ARCHIVED) {
          throw new BadRequestException(
            'That catalogue product is archived. Restore it before assigning it.',
          );
        }
        const already = await tx.product.findFirst({
          where: { businessId: business.id, catalogProductId: product.id },
          select: { id: true },
        });
        if (already) {
          throw new ConflictException({
            message: 'This seller already supplies that product.',
            details: { offerId: already.id },
          });
        }

        const offer = await tx.product.create({
          data: {
            businessId: business.id,
            name: product.name,
            sku: dto.sku,
            category: product.category,
            description: product.description,
            unit: product.unit,
            price: dto.price,
            stock: dto.stock,
            minOrderQuantity: dto.minOrderQuantity ?? 1,
            leadTimeDays: dto.leadTimeDays ?? null,
            images: [],
            status: ProductStatus.PUBLISHED,
            listed: isListed({
              status: ProductStatus.PUBLISHED,
              businessStatus: business.status,
              businessCanSell: business.canSell,
            }),
          },
          select: { id: true },
        });
        await this.catalog.mapOfferIn(tx, product.id, offer.id);
        await this.audit.record(tx, {
          actorType: 'employee',
          actorId: employeeId,
          businessId: business.id,
          action: 'product.assign',
          resource: 'product',
          resourceId: offer.id,
          after: {
            sku: dto.sku,
            price: dto.price,
            stock: dto.stock,
          },
        });
        return tx.product.findUniqueOrThrow({
          where: { id: offer.id },
          select: OFFER_RESULT,
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          message: 'The seller already uses that code for another product.',
          details: { field: 'sku' },
        });
      }
      throw error;
    }
  }

  private async load(tx: Prisma.TransactionClient, id: string) {
    const offer = await tx.product.findUnique({
      where: { id },
      select: {
        id: true,
        businessId: true,
        status: true,
        listed: true,
        validUntil: true,
        blockedAt: true,
        blockedReason: true,
        catalogProductId: true,
      },
    });
    if (!offer) throw new NotFoundException('Product not found');
    return offer;
  }
}
