import { Injectable, Logger } from '@nestjs/common';
import {
  InvoiceStatus,
  PaymentStatus,
  Prisma,
  WorkStatus,
} from '@prisma/client';
import {
  PlatformDbService,
  SYSTEM_ACTOR_ID,
} from '../tenant/platform-db.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit/audit.service';
import { refreshAvailability } from '../sourcing/sourcing';

/** Rows touched per sweep run: bounded so no sweep holds a long transaction. */
const BATCH = 1_000;
/** Revoked/expired sessions and finished jobs are kept this long, then deleted. */
const RETENTION_DAYS = 30;

export type SweepName =
  | 'offers.lapse'
  | 'invoices.overdue'
  | 'sessions.purge'
  | 'work.purge';

/**
 * Time-based bookkeeping nobody clicks: things that become true because a date
 * passed. Each sweep is an idempotent compare-and-set over a bounded batch, run as
 * Propanet's `system` actor on the scheduler's interval — safe to run on every API
 * process at once, and safe to run again after a crash.
 */
@Injectable()
export class SweepsService {
  private readonly logger = new Logger(SweepsService.name);

  constructor(
    private readonly platformDb: PlatformDbService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Every sweep, in dependency order. A failing sweep does not stop the rest. */
  async runAll(): Promise<Record<SweepName, number>> {
    const results = {} as Record<SweepName, number>;
    const sweeps: [SweepName, () => Promise<number>][] = [
      ['offers.lapse', () => this.lapseOffers()],
      ['invoices.overdue', () => this.markInvoicesOverdue()],
      ['sessions.purge', () => this.purgeSessions()],
      ['work.purge', () => this.purgeFinishedWork()],
    ];
    for (const [name, sweep] of sweeps) {
      try {
        results[name] = await sweep();
        if (results[name] > 0) {
          this.logger.log(`Sweep ${name}: ${results[name]} row(s)`);
        }
      } catch (error) {
        results[name] = -1;
        this.logger.error(
          `Sweep ${name} failed`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
    return results;
  }

  /**
   * An offer past its validUntil leaves sourcing: `listed` goes false (isListed()
   * says the same for any write after the date), and the catalogue's availability
   * follows. The supplier's own `status` is untouched — extending the offer's date
   * relists it.
   */
  lapseOffers(): Promise<number> {
    return this.system(async (tx) => {
      const offers = await tx.product.findMany({
        where: { listed: true, validUntil: { lt: new Date() } },
        select: { id: true, catalogProductId: true },
        take: BATCH,
      });
      if (offers.length === 0) return 0;
      const ids = offers.map((o) => o.id);
      const { count } = await tx.product.updateMany({
        where: { id: { in: ids }, listed: true },
        data: { listed: false },
      });
      await refreshAvailability(
        tx,
        offers.map((o) => o.catalogProductId),
      );
      await this.record(tx, 'offers.lapse', 'product', ids);
      return count;
    });
  }

  /**
   * Issued invoices past their due date become OVERDUE, and so does the payment
   * status on their orders — the flag the buyer's order list shows.
   */
  markInvoicesOverdue(): Promise<number> {
    return this.system((tx) => markInvoicesOverdue(tx));
  }

  /**
   * Refresh-token rows are written on every sign-in and refresh and were never
   * deleted. Rows revoked or expired more than RETENTION_DAYS ago are removed, in
   * batches. Identity plane: sessions carry no tenant and no RLS.
   */
  async purgeSessions(): Promise<number> {
    const cutoff = retentionCutoff();
    return this.prisma.$executeRaw`
      DELETE FROM "sessions" WHERE "id" IN (
        SELECT "id" FROM "sessions"
        WHERE "expires_at" < ${cutoff}
           OR ("revoked_at" IS NOT NULL AND "revoked_at" < ${cutoff})
        LIMIT ${BATCH * 10}
      )
    `;
  }

  /** Finished jobs are history once they are a month old. Failed ones stay. */
  purgeFinishedWork(): Promise<number> {
    const cutoff = retentionCutoff();
    return this.system(async (tx) => {
      return tx.$executeRaw`
        DELETE FROM "pending_work" WHERE "id" IN (
          SELECT "id" FROM "pending_work"
          WHERE "status" = ${WorkStatus.DONE}::"WorkStatus" AND "completed_at" < ${cutoff}
          LIMIT ${BATCH * 10}
        )
      `;
    });
  }

  private system<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.platformDb.runAsSystem(fn);
  }

  /** One platform audit row per sweep run that changed something. */
  private record(
    tx: Prisma.TransactionClient,
    action: SweepName,
    resource: string,
    ids: string[],
  ) {
    return this.audit.record(tx, {
      actorType: 'system',
      actorId: SYSTEM_ACTOR_ID,
      businessId: null,
      action: `sweep.${action}`,
      resource,
      after: { count: ids.length, ids: ids.slice(0, 100) },
    });
  }
}

/**
 * Flip ISSUED invoices past their due date to OVERDUE, with their orders' payment
 * status. Idempotent. Shared by the scheduled sweep and the staff "run now" action.
 */
export async function markInvoicesOverdue(
  tx: Prisma.TransactionClient,
): Promise<number> {
  const due = await tx.invoice.findMany({
    where: { status: InvoiceStatus.ISSUED, dueDate: { lt: new Date() } },
    select: { id: true, orderId: true },
    take: BATCH,
  });
  if (due.length === 0) return 0;
  const { count } = await tx.invoice.updateMany({
    where: { id: { in: due.map((i) => i.id) }, status: InvoiceStatus.ISSUED },
    data: { status: InvoiceStatus.OVERDUE },
  });
  await tx.order.updateMany({
    where: {
      id: { in: due.map((i) => i.orderId) },
      paymentStatus: { not: PaymentStatus.PAID },
    },
    data: { paymentStatus: PaymentStatus.OVERDUE },
  });
  return count;
}

function retentionCutoff(): Date {
  return new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
}
