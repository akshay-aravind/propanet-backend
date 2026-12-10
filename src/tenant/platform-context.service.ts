import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The identity of a Propanet staff member for a single platform request. Resolved
 * ONCE by PlatformContextMiddleware from the verified platform JWT — never from a
 * URL, query string, or header — and carried through the request in
 * AsyncLocalStorage, mirroring TenantContextService on the tenant plane.
 */
export interface PlatformContext {
  employeeId: string;
  email: string;
  /** Platform permission codes resolved from the employee's platform roles. */
  permissions: ReadonlySet<string>;
}

@Injectable()
export class PlatformContextService {
  private readonly als = new AsyncLocalStorage<PlatformContext>();

  run<T>(context: PlatformContext, fn: () => T): T {
    return this.als.run(context, fn);
  }

  get(): PlatformContext | undefined {
    return this.als.getStore();
  }

  /**
   * The active context, or throw. Guards against a platform-scoped query running
   * with no staff identity — which RLS would fail closed on anyway, but silently.
   */
  getRequired(): PlatformContext {
    const ctx = this.als.getStore();
    if (!ctx) {
      throw new InternalServerErrorException(
        'No platform context — a staff-scoped operation ran outside withPlatform().',
      );
    }
    return ctx;
  }
}
