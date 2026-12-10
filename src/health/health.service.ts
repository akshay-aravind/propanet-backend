import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

// A readiness probe must answer faster than the orchestrator's own timeout, or a
// slow database turns into "no healthy instances" across the whole fleet.
const DB_CHECK_TIMEOUT_MS = 2_000;

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Ready when the database answers. Throws 503 otherwise — the status code the
   * orchestrator reads to pull this instance out of rotation.
   */
  async readiness(): Promise<{ status: string; database: string }> {
    try {
      await this.withTimeout(this.prisma.$queryRaw`SELECT 1`);
      return { status: 'ok', database: 'up' };
    } catch (error) {
      // Logged in full for the operator; the response says only "not ready".
      this.logger.error(
        'Readiness check failed — database unreachable',
        error instanceof Error ? error.stack : String(error),
      );
      throw new ServiceUnavailableException({
        message: 'Not ready',
        details: { database: 'down' },
      });
    }
  }

  private withTimeout<T>(work: Promise<T>): Promise<T> {
    return Promise.race([
      work,
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error('database check timed out')),
          DB_CHECK_TIMEOUT_MS,
        ).unref(),
      ),
    ]);
  }
}
