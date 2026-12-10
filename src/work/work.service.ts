import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, WorkStatus } from '@prisma/client';
import { PlatformDbService } from '../tenant/platform-db.service';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';

/**
 * The kinds of background work. Payloads carry ids only, never rows.
 *
 * None is registered today: the only kind, `rfq.route` (inviting suppliers to quote on a
 * buyer's request), was retired with quote requests on 2026-11-14. The queue, its
 * retries and the staff console stay for the next piece of durable work; old jobs of a
 * retired kind fail with "No handler" and can be left to the purge.
 */
export type WorkKind = string;

export type WorkHandler = (
  payload: Record<string, unknown>,
) => Promise<Record<string, unknown> | void>;

/** How long a claimed job is reserved for its worker before another may take it. */
const LEASE_MS = 5 * 60_000;
/** Retry delay after the Nth failure: 30 s, 1 min, 2 min … capped at an hour. */
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60_000;
/** A job's recorded error is for staff to read, not a stack trace. */
const MAX_ERROR_LENGTH = 500;

export const WORK_FIELDS = {
  id: true,
  kind: true,
  payload: true,
  status: true,
  attempts: true,
  maxAttempts: true,
  runAfter: true,
  lastError: true,
  result: true,
  enqueuedBy: true,
  createdAt: true,
  updatedAt: true,
  completedAt: true,
} satisfies Prisma.PendingWorkSelect;

interface ClaimedJob {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

/**
 * Durable background work — the transactional outbox.
 *
 * A side effect that must not be lost is ENQUEUED inside the transaction that causes
 * it, atomically with the change, then run
 * after commit, and retried until it succeeds or is parked FAILED for staff to see.
 * There is no broker: the queue is a table, claimed with FOR UPDATE SKIP LOCKED so
 * any number of API processes can work it without taking the same job.
 *
 * Guarantees, and how:
 *   - never lost: the job commits with the change, or neither does;
 *   - at least once: a claimed job is leased, and a worker that dies mid-job leaves
 *     the lease to lapse and the job to be claimed again;
 *   - so handlers must be idempotent — each is a compare-and-set or an insert that
 *     skips duplicates;
 *   - bounded: exponential backoff, then FAILED after maxAttempts (the dead letter),
 *     counted on the staff dashboard and retried from the console.
 */
@Injectable()
export class WorkService {
  private readonly logger = new Logger(WorkService.name);
  private readonly handlers = new Map<string, WorkHandler>();

  constructor(private readonly platformDb: PlatformDbService) {}

  /** Handlers register themselves at boot; the queue knows kinds, not modules. */
  register(kind: WorkKind, handler: WorkHandler): void {
    this.handlers.set(kind, handler);
  }

  /**
   * Enqueue work in the CALLER's transaction. From a tenant transaction,
   * `enqueuedBy` must be the caller's own business (the insert policy checks it); a
   * tenant can never read the queue back, so this uses createMany (no RETURNING).
   * A `dedupeKey` makes enqueuing the same work twice, while it is still to do, a
   * no-op.
   */
  async enqueue(
    tx: Prisma.TransactionClient,
    input: {
      kind: WorkKind;
      payload: Record<string, string | number | boolean | null>;
      enqueuedBy: string;
      dedupeKey?: string;
      runAfter?: Date;
    },
  ): Promise<void> {
    await tx.pendingWork.createMany({
      data: [
        {
          kind: input.kind,
          payload: input.payload,
          enqueuedBy: input.enqueuedBy,
          dedupeKey: input.dedupeKey,
          runAfter: input.runAfter ?? new Date(),
        },
      ],
      skipDuplicates: true,
    });
  }

  /**
   * Run the pending job for a dedupe key right away, if it is due — the "after
   * commit" half of enqueue-then-run. Failure is recorded on the job for the
   * scheduler to retry; it never reaches the caller, whose own change has committed.
   */
  async runNow(dedupeKey: string): Promise<void> {
    const job = await this.platformDb.runAsSystem(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "pending_work"
        WHERE "dedupe_key" = ${dedupeKey}
          AND "status" = 'PENDING' AND "run_after" <= now()
        LIMIT 1
      `;
      return rows[0] ? this.claim(tx, rows[0].id) : null;
    });
    if (job) await this.execute(job);
  }

  /** Claim and run due jobs, one at a time, up to `limit`. Returns what happened. */
  async runDue(limit = 20): Promise<{ done: number; failed: number }> {
    const outcome = { done: 0, failed: 0 };
    for (let i = 0; i < limit; i++) {
      const job = await this.platformDb.runAsSystem((tx) => this.claim(tx));
      if (!job) break;
      const ok = await this.execute(job);
      if (ok) outcome.done++;
      else outcome.failed++;
    }
    return outcome;
  }

  /**
   * Take the next due job (or one specific job) and lease it. A RUNNING job whose
   * lease has lapsed is due again: its worker died.
   */
  private async claim(
    tx: Prisma.TransactionClient,
    jobId?: string,
  ): Promise<ClaimedJob | null> {
    const leaseUntil = new Date(Date.now() + LEASE_MS);
    const rows = await tx.$queryRaw<ClaimedJob[]>`
      UPDATE "pending_work"
      SET "status" = 'RUNNING',
          "locked_until" = ${leaseUntil},
          "attempts" = "attempts" + 1,
          "updatedAt" = now()
      WHERE "id" = (
        SELECT "id" FROM "pending_work"
        WHERE (
            ("status" = 'PENDING' AND "run_after" <= now())
            OR ("status" = 'RUNNING' AND "locked_until" < now())
          )
          ${jobId ? Prisma.sql`AND "id" = ${jobId}` : Prisma.empty}
        ORDER BY "run_after", "id"
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "kind", "payload", "attempts", "max_attempts"
    `;
    return rows[0] ?? null;
  }

  /** Run one claimed job and record the outcome. True if it succeeded. */
  private async execute(job: ClaimedJob): Promise<boolean> {
    const handler = this.handlers.get(job.kind);
    try {
      if (!handler) throw new Error(`No handler for work of kind ${job.kind}`);
      const result = await handler(job.payload);
      await this.platformDb.runAsSystem((tx) =>
        tx.pendingWork.updateMany({
          where: { id: job.id, status: WorkStatus.RUNNING },
          data: {
            status: WorkStatus.DONE,
            completedAt: new Date(),
            lockedUntil: null,
            lastError: null,
            result: (result ?? {}) as Prisma.InputJsonValue,
          },
        }),
      );
      return true;
    } catch (error) {
      const message = describe(error);
      const exhausted = job.attempts >= job.max_attempts;
      this.logger.error(
        `Work ${job.id} (${job.kind}) failed on attempt ${job.attempts}/${job.max_attempts}` +
          `${exhausted ? ' — parked as FAILED' : ''}: ${message}`,
        error instanceof Error ? error.stack : undefined,
      );
      await this.platformDb.runAsSystem((tx) =>
        tx.pendingWork.updateMany({
          where: { id: job.id, status: WorkStatus.RUNNING },
          data: {
            status: exhausted ? WorkStatus.FAILED : WorkStatus.PENDING,
            lockedUntil: null,
            lastError: message,
            runAfter: new Date(Date.now() + backoffMs(job.attempts)),
          },
        }),
      );
      return false;
    }
  }

  // ── Staff ──────────────────────────────────────────────────────────────────

  async list(query: {
    status?: WorkStatus;
    kind?: string;
    page?: number;
    limit?: number;
  }) {
    const { page, limit, skip } = pageWindow(query, {
      default: 25,
      max: 100,
    });
    const where: Prisma.PendingWorkWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.kind ? { kind: query.kind } : {}),
    };
    return this.platformDb.withPlatform(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.pendingWork.count({ where, take: COUNT_CAP }),
        tx.pendingWork.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: WORK_FIELDS,
        }),
      ]);
      return pageResult(rows, { total, page, limit });
    });
  }

  /** Put a FAILED job back in the queue with a fresh set of attempts. */
  async retry(id: string) {
    return this.platformDb.withPlatform(async (tx) => {
      const { count } = await tx.pendingWork.updateMany({
        where: { id, status: WorkStatus.FAILED },
        data: {
          status: WorkStatus.PENDING,
          attempts: 0,
          runAfter: new Date(),
          lockedUntil: null,
        },
      });
      if (count !== 1) {
        throw new NotFoundException('No failed job with that id');
      }
      return tx.pendingWork.findUniqueOrThrow({
        where: { id },
        select: WORK_FIELDS,
      });
    });
  }

  /** Queue depth by state, for the staff dashboard. */
  async counts(tx: Prisma.TransactionClient) {
    const groups = await tx.pendingWork.groupBy({
      by: ['status'],
      where: { status: { not: WorkStatus.DONE } },
      _count: { _all: true },
    });
    const by = Object.fromEntries(groups.map((g) => [g.status, g._count._all]));
    return {
      pending: (by.PENDING ?? 0) + (by.RUNNING ?? 0),
      failed: by.FAILED ?? 0,
    };
  }
}

export function backoffMs(attempts: number): number {
  return Math.min(
    BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1),
    BACKOFF_MAX_MS,
  );
}

function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, MAX_ERROR_LENGTH);
}
