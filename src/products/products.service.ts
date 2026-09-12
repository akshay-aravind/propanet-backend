import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { AuditService } from '../common/audit/audit.service';
import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { ListProductsQueryDto } from './dto/list-products.dto';

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;

const PRODUCT_FIELDS = {
  id: true,
  name: true,
  sku: true,
  category: true,
  description: true,
  price: true,
  stock: true,
  images: true,
  createdAt: true,
} satisfies Prisma.ProductSelect;

// A duplicate sku within the same business trips the [business_id, sku] unique
// constraint (P2002). Translate to a 409, never a leaked 500.
function isSkuConflict(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

/**
 * Product catalogue for one business. Every operation runs through withTenant(), so
 * RLS scopes it to the caller's business automatically — a query that omitted its own
 * business filter would still see only this tenant's rows. Reads across tenants are
 * structurally impossible, and a cross-tenant id simply resolves to "not found".
 */
@Injectable()
export class ProductsService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly audit: AuditService,
  ) {}

  async create(dto: CreateProductDto) {
    const businessId = this.context.getRequired().businessId;

    try {
      return await this.tenantDb.withTenant(async (tx) => {
        const product = await tx.product.create({
          // business_id must equal the active tenant to satisfy the RLS WITH CHECK.
          data: {
            businessId,
            name: dto.name,
            sku: dto.sku,
            category: dto.category,
            description: dto.description,
            price: dto.price,
            stock: dto.stock,
            images: dto.images ?? [],
          },
          select: PRODUCT_FIELDS,
        });

        await this.audit.logTenantAction(tx, {
          action: 'product.create',
          resource: 'product',
          resourceId: product.id,
          after: {
            name: product.name,
            sku: product.sku,
            price: product.price,
            stock: product.stock,
          },
        });

        return product;
      });
    } catch (error) {
      if (isSkuConflict(error)) {
        throw new ConflictException('A product with that SKU already exists');
      }
      throw error;
    }
  }

  async list(query: ListProductsQueryDto) {
    const businessId = this.context.getRequired().businessId;
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, query.limit ?? DEFAULT_PAGE_SIZE),
    );
    const skip = (page - 1) * limit;

    // Explicit tenant filter — defense in depth alongside RLS. If the app is ever
    // misconfigured onto a BYPASSRLS/superuser connection, this still scopes the read.
    const where: Prisma.ProductWhereInput = {
      businessId,
      ...(query.search
        ? { name: { contains: query.search, mode: 'insensitive' } }
        : {}),
    };

    return this.tenantDb.withTenant(async (tx) => {
      const [total, data] = await Promise.all([
        tx.product.count({ where }),
        tx.product.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          select: PRODUCT_FIELDS,
        }),
      ]);

      const totalPages = Math.ceil(total / limit);
      return {
        data,
        meta: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage: page < totalPages,
        },
      };
    });
  }

  async findOne(id: string) {
    const businessId = this.context.getRequired().businessId;
    // findFirst with an explicit business filter (not findUnique by id alone): the
    // tenant scope is part of the query, with RLS as the backstop. A cross-tenant id
    // resolves to null → 404.
    const product = await this.tenantDb.withTenant((tx) =>
      tx.product.findFirst({
        where: { id, businessId },
        select: PRODUCT_FIELDS,
      }),
    );
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  async update(id: string, dto: UpdateProductDto) {
    const businessId = this.context.getRequired().businessId;
    try {
      return await this.tenantDb.withTenant(async (tx) => {
        // Ownership is confirmed by the tenant-scoped read before we mutate by id.
        const before = await tx.product.findFirst({
          where: { id, businessId },
          select: PRODUCT_FIELDS,
        });
        if (!before) throw new NotFoundException('Product not found');

        const product = await tx.product.update({
          where: { id },
          data: dto,
          select: PRODUCT_FIELDS,
        });

        await this.audit.logTenantAction(tx, {
          action: 'product.update',
          resource: 'product',
          resourceId: id,
          before,
          after: product,
        });

        return product;
      });
    } catch (error) {
      if (isSkuConflict(error)) {
        throw new ConflictException('A product with that SKU already exists');
      }
      throw error;
    }
  }

  async remove(id: string) {
    const businessId = this.context.getRequired().businessId;
    return this.tenantDb.withTenant(async (tx) => {
      const before = await tx.product.findFirst({
        where: { id, businessId },
        select: PRODUCT_FIELDS,
      });
      if (!before) throw new NotFoundException('Product not found');

      await tx.product.delete({ where: { id } });

      await this.audit.logTenantAction(tx, {
        action: 'product.delete',
        resource: 'product',
        resourceId: id,
        before,
      });

      return { id, deleted: true };
    });
  }
}
