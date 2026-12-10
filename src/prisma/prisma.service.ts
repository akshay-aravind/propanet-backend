import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { ConfigService } from '@nestjs/config';

/**
 * The raw Prisma client.
 *
 * Direct use is limited to identity-plane tables (`users`, `sessions`) in the auth
 * and onboarding services, and to the health probe. Everything business-scoped goes
 * through TenantDbService.withTenant() or PlatformDbService — those wrap the query
 * in the transaction that sets the RLS GUC, and skipping them means querying with
 * no tenant scope at all.
 */
@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  constructor(config: ConfigService) {
    const adapter = new PrismaPg({
      connectionString: process.env.DATABASE_URL!,
      max: config.get<number>('dbPoolMax') ?? 10,
      // Server-side, per connection: Postgres itself cancels a runaway statement.
      // A pathological search at scale then fails in bounded time instead of
      // queueing every other request behind it for the pool.
      statement_timeout: config.get<number>('dbStatementTimeoutMs') ?? 5000,
    });

    super({ adapter });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  /**
   * Close the pool on shutdown. Wired up by `enableShutdownHooks()` in main.ts, so
   * a rolling deploy drains connections instead of severing in-flight transactions
   * and leaving Postgres to time them out.
   */
  async onModuleDestroy(): Promise<void> {
    this.logger.log('Closing database connections');
    await this.$disconnect();
  }
}
