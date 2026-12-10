import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  InvoiceStatus,
  OrderStatus,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { nextReference } from '../common/references';
import { round2 } from '../common/money';
import { isUniqueViolation } from '../common/prisma-errors';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { referenceSearch } from '../common/list-helpers';
import { buyerLineCode } from '../orders/orders.serializer';
import { markInvoicesOverdue } from '../work/sweeps.service';
import { ListInvoicesQueryDto } from './dto/list-invoices.dto';
import {
  ListPlatformInvoicesQueryDto,
  RecordPaymentDto,
} from './dto/invoice-actions.dto';

const PAGE_SIZES = { default: 20, max: 100 };

// Net terms for a newly issued invoice when the caller does not set a date. Payment
// terms per customer are a business decision not made yet; this is the placeholder
// the system has always used.
const DEFAULT_PAYMENT_TERMS_DAYS = 30;

export const INVOICE_FIELDS = {
  id: true,
  number: true,
  orderId: true,
  buyerBusinessId: true,
  status: true,
  currency: true,
  subtotal: true,
  taxRate: true,
  taxTotal: true,
  total: true,
  amountPaid: true,
  dueDate: true,
  issuedAt: true,
  paidAt: true,
  voidedAt: true,
  voidReason: true,
  createdAt: true,
} satisfies Prisma.InvoiceSelect;

export const PAYMENT_FIELDS = {
  id: true,
  amount: true,
  reference: true,
  receivedAt: true,
  createdAt: true,
} satisfies Prisma.InvoicePaymentSelect;

type InvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof INVOICE_FIELDS }>;

/**
 * Billing: Propanet's invoices to buyers, and the payments received against them.
 *
 * Propanet is the merchant of record, so an invoice is raised BY Propanet TO the
 * buyer — tenants read their invoices, they never write them, and a supplier has no
 * access to them at all (what Propanet owes a supplier is a SupplierPayable).
 *
 * Payments are a LEDGER: each is a row with a reference unique per invoice, and
 * `amount_paid` is their sum, maintained under the invoice's row lock. A payment
 * recorded twice is applied once.
 */
@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
    private readonly platformDb: PlatformDbService,
    private readonly platformContext: PlatformContextService,
    private readonly audit: AuditService,
  ) {}

  // ── Tenant reads (the buyer) ───────────────────────────────────────────────

  async list(query: ListInvoicesQueryDto) {
    const { businessId } = this.context.getRequired();
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);

    const where: Prisma.InvoiceWhereInput = {
      buyerBusinessId: businessId,
      // A draft invoice is Propanet's working state — never shown, including when
      // asked for by name. The requested status narrows this, never replaces it.
      AND: [
        { status: { not: InvoiceStatus.DRAFT } },
        ...(query.status ? [{ status: query.status }] : []),
      ],
    };

    return this.tenantDb.withTenant(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.invoice.count({ where, take: COUNT_CAP }),
        tx.invoice.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            ...INVOICE_FIELDS,
            order: { select: { reference: true, status: true } },
          },
        }),
      ]);
      return pageResult(
        rows.map(({ order, ...invoice }) => ({
          ...toBuyerInvoice(invoice),
          order,
        })),
        { total, page, limit },
      );
    });
  }

  async findOne(id: string) {
    const { businessId } = this.context.getRequired();

    return this.tenantDb.withTenant(async (tx) => {
      const row = await tx.invoice.findFirst({
        where: {
          id,
          buyerBusinessId: businessId,
          status: { not: InvoiceStatus.DRAFT },
        },
        select: {
          ...INVOICE_FIELDS,
          payments: { select: PAYMENT_FIELDS, orderBy: { receivedAt: 'asc' } },
          order: {
            select: {
              reference: true,
              status: true,
              shippingAddress: true,
              lines: {
                orderBy: { id: 'asc' },
                select: {
                  name: true,
                  sku: true,
                  unit: true,
                  quantity: true,
                  unitPrice: true,
                  lineTotal: true,
                },
              },
            },
          },
        },
      });
      if (!row) throw new NotFoundException('Invoice not found');
      const { payments, order, ...invoice } = row;
      return {
        ...toBuyerInvoice(invoice),
        order: {
          ...order,
          // Propanet's codes only, as on the buyer's order (buyerLineCode).
          lines: order.lines.map((line) => ({
            ...line,
            sku: buyerLineCode(line.sku),
          })),
        },
        payments,
      };
    });
  }

  // ── Platform ───────────────────────────────────────────────────────────────

  async listForPlatform(query: ListPlatformInvoicesQueryDto) {
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);
    const where: Prisma.InvoiceWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.buyerBusinessId
        ? { buyerBusinessId: query.buyerBusinessId }
        : {}),
      ...(query.search ? referenceSearch(query.search, 'INV', 'number') : {}),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.invoice.count({ where, take: COUNT_CAP }),
        tx.invoice.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            ...INVOICE_FIELDS,
            buyerBusiness: { select: { id: true, name: true } },
            order: { select: { reference: true, status: true } },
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

  /**
   * Raise Propanet's invoice for an order.
   *
   * Amounts are copied from the order rather than recomputed: the buyer agreed to
   * the order's total, and an invoice that disagrees with the order it bills is a
   * dispute waiting to happen. A correction is a void and a reissue, which leaves both
   * documents in the record.
   */
  async issueForOrder(orderId: string, dueDate?: string) {
    const { employeeId } = this.platformContext.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      // Lock the order for the rest of the transaction: two staff issuing at once
      // would both pass the "already invoiced?" read. The second waits here and then
      // sees the first invoice (and a partial unique index backs this up).
      await tx.$queryRaw`SELECT id FROM "orders" WHERE id = ${orderId} FOR UPDATE`;

      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          reference: true,
          status: true,
          buyerBusinessId: true,
          currency: true,
          subtotal: true,
          taxRate: true,
          taxTotal: true,
          total: true,
        },
      });
      if (!order) throw new NotFoundException('Order not found');

      if (order.status === OrderStatus.CANCELLED) {
        throw new BadRequestException('A cancelled order cannot be invoiced');
      }
      if (order.status === OrderStatus.DRAFT) {
        throw new BadRequestException('This order has not been placed yet');
      }

      const existing = await tx.invoice.findFirst({
        where: { orderId, status: { not: InvoiceStatus.VOID } },
        select: { id: true, number: true },
      });
      if (existing) {
        throw new ConflictException(
          `Order ${order.reference} is already invoiced as ${existing.number}`,
        );
      }

      const number = await nextReference(tx, 'invoice');
      const due = dueDate ? new Date(dueDate) : defaultDueDate();

      const invoice = await tx.invoice.create({
        data: {
          number,
          orderId: order.id,
          buyerBusinessId: order.buyerBusinessId,
          status: InvoiceStatus.ISSUED,
          currency: order.currency,
          subtotal: order.subtotal,
          taxRate: order.taxRate,
          taxTotal: order.taxTotal,
          total: order.total,
          dueDate: due,
          issuedAt: new Date(),
        },
        select: INVOICE_FIELDS,
      });

      await tx.order.update({
        where: { id: order.id },
        data: { paymentStatus: PaymentStatus.UNPAID },
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: order.buyerBusinessId,
        onBehalfOf: order.buyerBusinessId,
        action: 'invoice.issue',
        resource: 'invoice',
        resourceId: invoice.id,
        after: { number: invoice.number, total: invoice.total },
      });

      this.logger.log(`Invoice ${number} issued for order ${order.reference}`);
      return invoice;
    });
  }

  /**
   * Record a payment received against an invoice — idempotently.
   *
   * The invoice row is locked first, so concurrent payments are applied one after
   * the other and none is lost. Then the payment's reference decides:
   *   - seen before with the same amount → a retry: the original payment is
   *     returned, nothing is applied again (`replayed: true`);
   *   - seen before with a different amount → a conflict: two different payments
   *     cannot share a reference, and guessing which is right is not ours to do;
   *   - new → recorded, and the invoice's paid amount and status follow.
   * The (invoice, reference) unique index is the backstop if two requests ever
   * slipped past the lock.
   */
  async recordPayment(id: string, dto: RecordPaymentDto) {
    const { employeeId } = this.platformContext.getRequired();
    const reference = dto.reference.trim();

    try {
      return await this.platformDb.withPlatform(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "invoices" WHERE id = ${id} FOR UPDATE`;

        const invoice = await tx.invoice.findUnique({
          where: { id },
          select: INVOICE_FIELDS,
        });
        if (!invoice) throw new NotFoundException('Invoice not found');

        const prior = await tx.invoicePayment.findUnique({
          where: { invoiceId_reference: { invoiceId: id, reference } },
          select: PAYMENT_FIELDS,
        });
        if (prior) {
          if (round2(prior.amount) !== round2(dto.amount)) {
            throw new ConflictException({
              message: `Payment ${reference} is already recorded against this invoice for a different amount (${prior.amount}).`,
              details: { reference, recordedAmount: prior.amount },
            });
          }
          return {
            replayed: true,
            payment: prior,
            invoice: await this.readForPlatform(tx, id),
          };
        }

        if (invoice.status === InvoiceStatus.VOID) {
          throw new BadRequestException('This invoice has been voided');
        }
        if (invoice.status === InvoiceStatus.DRAFT) {
          throw new BadRequestException('This invoice has not been issued');
        }

        const amountPaid = round2(invoice.amountPaid + dto.amount);
        if (amountPaid > invoice.total) {
          throw new BadRequestException(
            `That payment would exceed the invoice total (balance ${balanceOf(invoice)})`,
          );
        }
        const settled = amountPaid >= invoice.total;

        const payment = await tx.invoicePayment.create({
          data: {
            invoiceId: id,
            businessId: invoice.buyerBusinessId,
            amount: dto.amount,
            reference,
            receivedAt: dto.paidAt ? new Date(dto.paidAt) : new Date(),
            recordedBy: employeeId,
          },
          select: PAYMENT_FIELDS,
        });

        await tx.invoice.update({
          where: { id },
          data: {
            amountPaid,
            status: settled ? InvoiceStatus.PAID : invoice.status,
            paidAt: settled ? new Date() : null,
          },
        });
        // The order's payment flag follows the invoice: it is what the buyer's order
        // list shows, and it must agree with the invoice in every state.
        if (settled) {
          await tx.order.update({
            where: { id: invoice.orderId },
            data: { paymentStatus: PaymentStatus.PAID },
          });
        }

        await this.audit.record(tx, {
          actorType: 'employee',
          actorId: employeeId,
          businessId: invoice.buyerBusinessId,
          onBehalfOf: invoice.buyerBusinessId,
          action: 'invoice.payment',
          resource: 'invoice',
          resourceId: id,
          before: { amountPaid: invoice.amountPaid, status: invoice.status },
          after: {
            amountPaid,
            status: settled ? InvoiceStatus.PAID : invoice.status,
            paymentId: payment.id,
            reference,
            amount: dto.amount,
          },
        });

        return {
          replayed: false,
          payment,
          invoice: await this.readForPlatform(tx, id),
        };
      });
    } catch (error) {
      // Two requests past the lock at once is not possible while the lock holds;
      // if it ever happens, the unique index turns the loser into this 409.
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          `Payment ${reference} was recorded by another request. Refresh to see it.`,
        );
      }
      throw error;
    }
  }

  /**
   * Void an invoice. Never deletes: a billing document that was sent to a customer
   * has to stay in the record even when it was wrong, so corrections are a void plus
   * a reissue rather than an edit.
   */
  async void(id: string, reason: string) {
    const { employeeId } = this.platformContext.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      // Same lock as recordPayment, so a payment cannot land between the
      // "no payments yet?" check and the void.
      await tx.$queryRaw`SELECT id FROM "invoices" WHERE id = ${id} FOR UPDATE`;

      const invoice = await tx.invoice.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          buyerBusinessId: true,
          amountPaid: true,
          orderId: true,
        },
      });
      if (!invoice) throw new NotFoundException('Invoice not found');
      if (invoice.status === InvoiceStatus.VOID) {
        throw new BadRequestException('This invoice is already void');
      }
      if (invoice.amountPaid > 0) {
        throw new BadRequestException(
          'This invoice has payments against it. Refund them before voiding.',
        );
      }

      await tx.invoice.update({
        where: { id },
        data: {
          status: InvoiceStatus.VOID,
          voidedAt: new Date(),
          voidReason: reason,
        },
      });
      // Nothing is owed on a void invoice; the order is unpaid until reissued.
      await tx.order.update({
        where: { id: invoice.orderId },
        data: { paymentStatus: PaymentStatus.UNPAID },
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        businessId: invoice.buyerBusinessId,
        onBehalfOf: invoice.buyerBusinessId,
        action: 'invoice.void',
        resource: 'invoice',
        resourceId: id,
        before: { status: invoice.status },
        after: { status: InvoiceStatus.VOID, reason },
      });

      return this.readForPlatform(tx, id);
    });
  }

  /** Flip issued invoices past their due date to OVERDUE. Idempotent. */
  async markOverdue(): Promise<{ updated: number }> {
    return this.platformDb.withPlatform(async (tx) => ({
      updated: await markInvoicesOverdue(tx),
    }));
  }

  private async readForPlatform(tx: Prisma.TransactionClient, id: string) {
    const row = await tx.invoice.findUnique({
      where: { id },
      select: {
        ...INVOICE_FIELDS,
        buyerBusiness: { select: { id: true, name: true } },
        order: { select: { id: true, reference: true, status: true } },
        payments: {
          orderBy: { receivedAt: 'asc' },
          select: { ...PAYMENT_FIELDS, recordedBy: true },
        },
      },
    });
    if (!row) throw new NotFoundException('Invoice not found');
    return { ...row, balance: balanceOf(row) };
  }
}

/**
 * The buyer's view of Propanet's invoice. Fields are listed: the seller is Propanet,
 * and nothing about any supplier exists on the row to leak.
 */
function toBuyerInvoice(invoice: InvoiceRow) {
  return {
    id: invoice.id,
    number: invoice.number,
    orderId: invoice.orderId,
    status: invoice.status,
    currency: invoice.currency,
    subtotal: invoice.subtotal,
    taxRate: invoice.taxRate,
    taxTotal: invoice.taxTotal,
    total: invoice.total,
    amountPaid: invoice.amountPaid,
    balance: balanceOf(invoice),
    dueDate: invoice.dueDate,
    issuedAt: invoice.issuedAt,
    paidAt: invoice.paidAt,
    voidedAt: invoice.voidedAt,
    voidReason: invoice.voidReason,
    createdAt: invoice.createdAt,
    seller: 'Propanet',
  };
}

function balanceOf(invoice: {
  total: number;
  amountPaid: number;
  status: InvoiceStatus;
}): number {
  return invoice.status === InvoiceStatus.VOID
    ? 0
    : round2(invoice.total - invoice.amountPaid);
}

function defaultDueDate(): Date {
  const due = new Date();
  due.setDate(due.getDate() + DEFAULT_PAYMENT_TERMS_DAYS);
  return due;
}
