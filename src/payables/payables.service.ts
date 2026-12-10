import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PayableStatus, Prisma } from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { requireCapability } from '../tenant/capabilities';
import { AuditService } from '../common/audit/audit.service';
import { round2 } from '../common/money';
import { isUniqueViolation } from '../common/prisma-errors';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { RecordPaymentDto } from '../invoices/dto/invoice-actions.dto';
import {
  ListPayablesQueryDto,
  ListPlatformPayablesQueryDto,
  UpdatePayableDto,
} from './dto/payable.dto';

const PAGE_SIZES = { default: 20, max: 100 };

export const PAYABLE_FIELDS = {
  id: true,
  reference: true,
  businessId: true,
  purchaseOrderId: true,
  status: true,
  currency: true,
  amount: true,
  amountPaid: true,
  supplierInvoiceRef: true,
  dueDate: true,
  paidAt: true,
  voidedAt: true,
  voidReason: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.SupplierPayableSelect;

const SUPPLIER_PAYMENT_FIELDS = {
  id: true,
  amount: true,
  reference: true,
  paidAt: true,
  createdAt: true,
} satisfies Prisma.SupplierPaymentSelect;

type PayableRow = Prisma.SupplierPayableGetPayload<{
  select: typeof PAYABLE_FIELDS;
}>;

/**
 * What Propanet owes its suppliers — the purchase side's counterpart to invoices.
 *
 * A payable is raised automatically when a purchase order is delivered, for the
 * purchase order's total (FulfilmentService). Payments TO the supplier are a ledger,
 * idempotent on (payable, reference) exactly like payments received from buyers.
 *
 * Supplier-owned rows: the supplier reads its own payables; Propanet manages them.
 * No buyer and no selling price appears anywhere here.
 *
 * Payment terms, settlement runs, consolidated supplier invoices and credit notes are
 * business decisions not made yet (docs/commercial-model.md); nothing here invents
 * them. Staff record the supplier's invoice number and a due date as facts.
 */
@Injectable()
export class PayablesService {
  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly platformDb: PlatformDbService,
    private readonly platformContext: PlatformContextService,
    private readonly audit: AuditService,
  ) {}

  // ── Supplier reads ─────────────────────────────────────────────────────────

  async list(query: ListPayablesQueryDto) {
    const businessId = this.supplier();
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);
    const where: Prisma.SupplierPayableWhereInput = {
      businessId,
      ...(query.status ? { status: query.status } : {}),
    };

    return this.tenantDb.withTenant(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.supplierPayable.count({ where, take: COUNT_CAP }),
        tx.supplierPayable.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            ...PAYABLE_FIELDS,
            purchaseOrder: { select: { reference: true } },
          },
        }),
      ]);
      return pageResult(
        rows.map(({ purchaseOrder, ...payable }) => ({
          ...toSupplierPayable(payable),
          purchaseOrder,
        })),
        { total, page, limit },
      );
    });
  }

  async findOne(id: string) {
    const businessId = this.supplier();
    return this.tenantDb.withTenant(async (tx) => {
      const row = await tx.supplierPayable.findFirst({
        where: { id, businessId },
        select: {
          ...PAYABLE_FIELDS,
          purchaseOrder: {
            select: { id: true, reference: true, deliveredAt: true },
          },
          payments: {
            select: SUPPLIER_PAYMENT_FIELDS,
            orderBy: { paidAt: 'asc' },
          },
        },
      });
      if (!row) throw new NotFoundException('Payable not found');
      const { purchaseOrder, payments, ...payable } = row;
      return { ...toSupplierPayable(payable), purchaseOrder, payments };
    });
  }

  // ── Platform ───────────────────────────────────────────────────────────────

  async listForPlatform(query: ListPlatformPayablesQueryDto) {
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);
    const where: Prisma.SupplierPayableWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.businessId ? { businessId: query.businessId } : {}),
      ...(query.search
        ? {
            OR: [
              { reference: { contains: query.search, mode: 'insensitive' } },
              {
                supplierInvoiceRef: {
                  contains: query.search,
                  mode: 'insensitive',
                },
              },
            ],
          }
        : {}),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.supplierPayable.count({ where, take: COUNT_CAP }),
        tx.supplierPayable.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            ...PAYABLE_FIELDS,
            business: { select: { id: true, name: true } },
            purchaseOrder: {
              select: {
                id: true,
                reference: true,
                order: { select: { id: true, reference: true } },
              },
            },
          },
        }),
      ]);
      return pageResult(
        rows.map((row) => ({ ...row, balance: balanceOf(row) })),
        { total, page, limit },
      );
    });
  }

  async getForPlatform(id: string) {
    return this.platformDb.withPlatform((tx) => this.readForPlatform(tx, id));
  }

  /** Record the supplier's invoice number and the agreed due date. */
  async update(id: string, dto: UpdatePayableDto) {
    const { employeeId } = this.platformContext.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const before = await tx.supplierPayable.findUnique({
        where: { id },
        select: PAYABLE_FIELDS,
      });
      if (!before) throw new NotFoundException('Payable not found');
      if (before.status === PayableStatus.VOID) {
        throw new BadRequestException('This payable has been voided');
      }

      await tx.supplierPayable.update({
        where: { id },
        data: {
          ...(dto.supplierInvoiceRef !== undefined
            ? { supplierInvoiceRef: dto.supplierInvoiceRef.trim() }
            : {}),
          ...(dto.dueDate !== undefined
            ? { dueDate: new Date(dto.dueDate) }
            : {}),
        },
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: before.businessId,
        onBehalfOf: before.businessId,
        action: 'payable.update',
        resource: 'supplier_payable',
        resourceId: id,
        before: {
          supplierInvoiceRef: before.supplierInvoiceRef,
          dueDate: before.dueDate?.toISOString() ?? null,
        },
        after: { ...dto },
      });
      return this.readForPlatform(tx, id);
    });
  }

  /**
   * Record a payment Propanet made to a supplier — idempotently, on (payable,
   * reference), with the same rules as InvoicesService.recordPayment: the payable row
   * is locked, a repeated reference with the same amount returns the original, a
   * repeated reference with a different amount is a conflict, and no payment may take
   * the paid amount past what is owed.
   */
  async recordPayment(id: string, dto: RecordPaymentDto) {
    const { employeeId } = this.platformContext.getRequired();
    const reference = dto.reference.trim();

    try {
      return await this.platformDb.withPlatform(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "supplier_payables" WHERE id = ${id} FOR UPDATE`;

        const payable = await tx.supplierPayable.findUnique({
          where: { id },
          select: PAYABLE_FIELDS,
        });
        if (!payable) throw new NotFoundException('Payable not found');

        const prior = await tx.supplierPayment.findUnique({
          where: { payableId_reference: { payableId: id, reference } },
          select: SUPPLIER_PAYMENT_FIELDS,
        });
        if (prior) {
          if (round2(prior.amount) !== round2(dto.amount)) {
            throw new ConflictException({
              message: `Payment ${reference} is already recorded against this payable for a different amount (${prior.amount}).`,
              details: { reference, recordedAmount: prior.amount },
            });
          }
          return {
            replayed: true,
            payment: prior,
            payable: await this.readForPlatform(tx, id),
          };
        }

        if (payable.status === PayableStatus.VOID) {
          throw new BadRequestException('This payable has been voided');
        }
        const amountPaid = round2(payable.amountPaid + dto.amount);
        if (amountPaid > payable.amount) {
          throw new BadRequestException(
            `That payment would exceed what is owed (balance ${balanceOf(payable)})`,
          );
        }
        const settled = amountPaid >= payable.amount;

        const payment = await tx.supplierPayment.create({
          data: {
            payableId: id,
            businessId: payable.businessId,
            amount: dto.amount,
            reference,
            paidAt: dto.paidAt ? new Date(dto.paidAt) : new Date(),
            recordedBy: employeeId,
          },
          select: SUPPLIER_PAYMENT_FIELDS,
        });
        await tx.supplierPayable.update({
          where: { id },
          data: {
            amountPaid,
            status: settled ? PayableStatus.PAID : PayableStatus.OPEN,
            paidAt: settled ? new Date() : null,
          },
        });

        await this.audit.record(tx, {
          actorType: 'employee',
          actorId: employeeId,
          businessId: payable.businessId,
          onBehalfOf: payable.businessId,
          action: 'payable.payment',
          resource: 'supplier_payable',
          resourceId: id,
          before: { amountPaid: payable.amountPaid, status: payable.status },
          after: {
            amountPaid,
            status: settled ? PayableStatus.PAID : PayableStatus.OPEN,
            paymentId: payment.id,
            reference,
            amount: dto.amount,
          },
        });

        return {
          replayed: false,
          payment,
          payable: await this.readForPlatform(tx, id),
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          `Payment ${reference} was recorded by another request. Refresh to see it.`,
        );
      }
      throw error;
    }
  }

  /** Void a payable raised in error. Only while nothing has been paid against it. */
  async void(id: string, reason: string) {
    const { employeeId } = this.platformContext.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "supplier_payables" WHERE id = ${id} FOR UPDATE`;
      const payable = await tx.supplierPayable.findUnique({
        where: { id },
        select: PAYABLE_FIELDS,
      });
      if (!payable) throw new NotFoundException('Payable not found');
      if (payable.status === PayableStatus.VOID) {
        throw new BadRequestException('This payable is already void');
      }
      if (payable.amountPaid > 0) {
        throw new BadRequestException(
          'This payable has payments against it and cannot be voided',
        );
      }
      await tx.supplierPayable.update({
        where: { id },
        data: {
          status: PayableStatus.VOID,
          voidedAt: new Date(),
          voidReason: reason,
        },
      });
      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: payable.businessId,
        onBehalfOf: payable.businessId,
        action: 'payable.void',
        resource: 'supplier_payable',
        resourceId: id,
        before: { status: payable.status },
        after: { status: PayableStatus.VOID, reason },
      });
      return this.readForPlatform(tx, id);
    });
  }

  private async readForPlatform(tx: Prisma.TransactionClient, id: string) {
    const row = await tx.supplierPayable.findUnique({
      where: { id },
      select: {
        ...PAYABLE_FIELDS,
        business: { select: { id: true, name: true } },
        purchaseOrder: {
          select: {
            id: true,
            reference: true,
            total: true,
            deliveredAt: true,
            order: { select: { id: true, reference: true } },
          },
        },
        payments: {
          orderBy: { paidAt: 'asc' },
          select: { ...SUPPLIER_PAYMENT_FIELDS, recordedBy: true },
        },
      },
    });
    if (!row) throw new NotFoundException('Payable not found');
    return { ...row, balance: balanceOf(row) };
  }

  private supplier(): string {
    const ctx = this.context.getRequired();
    requireCapability(ctx, 'sell');
    return ctx.businessId;
  }
}

/** The supplier's view: its own money, owed by Propanet. */
function toSupplierPayable(payable: PayableRow) {
  return {
    id: payable.id,
    reference: payable.reference,
    purchaseOrderId: payable.purchaseOrderId,
    status: payable.status,
    currency: payable.currency,
    amount: payable.amount,
    amountPaid: payable.amountPaid,
    balance: balanceOf(payable),
    supplierInvoiceRef: payable.supplierInvoiceRef,
    dueDate: payable.dueDate,
    paidAt: payable.paidAt,
    voidedAt: payable.voidedAt,
    createdAt: payable.createdAt,
    payer: 'Propanet',
  };
}

function balanceOf(payable: {
  amount: number;
  amountPaid: number;
  status: PayableStatus;
}): number {
  return payable.status === PayableStatus.VOID
    ? 0
    : round2(payable.amount - payable.amountPaid);
}
