import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WorkService } from './work.service';
import { SweepsService } from './sweeps.service';

/**
 * The in-process scheduler: polls the work queue and runs the sweeps.
 *
 * Deliberately not a job framework. Every API process runs one; they coordinate
 * through the database (SKIP LOCKED claims, compare-and-set sweeps), so there is
 * nothing to elect and nothing to fail over. A process that stops simply stops
 * polling; its leased jobs are picked up by the others once the lease lapses.
 *
 * Off under NODE_ENV=test by default: the e2e suite drives the queue explicitly
 * (POST /platform/v1/work/run) so its assertions do not race a timer.
 */
@Injectable()
export class SchedulerService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(SchedulerService.name);
  private timers: NodeJS.Timeout[] = [];
  private inFlight: Promise<unknown> | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly work: WorkService,
    private readonly sweeps: SweepsService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.get<boolean>('schedulerEnabled')) return;

    const pollMs = this.config.get<number>('workPollMs') ?? 5_000;
    const sweepMs = this.config.get<number>('sweepIntervalMs') ?? 300_000;

    // unref: a timer must never be what keeps a shutting-down process alive.
    this.timers.push(
      setInterval(
        () => void this.once(() => this.work.runDue()),
        pollMs,
      ).unref(),
      setInterval(
        () => void this.once(() => this.sweeps.runAll()),
        sweepMs,
      ).unref(),
    );
    this.logger.log(
      `Scheduler running: work every ${pollMs} ms, sweeps every ${sweepMs} ms`,
    );
  }

  async onApplicationShutdown(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    // Let a run in progress finish its transaction rather than cutting it off.
    await this.inFlight?.catch(() => undefined);
  }

  /** One run at a time per process: a slow sweep never overlaps the next tick. */
  private async once(run: () => Promise<unknown>): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = run()
      .catch((error: unknown) =>
        this.logger.error(
          'Scheduled run failed',
          error instanceof Error ? error.stack : String(error),
        ),
      )
      .finally(() => {
        this.inFlight = null;
      });
    await this.inFlight;
  }
}
