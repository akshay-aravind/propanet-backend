import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { TenantContext } from './tenant-context';

/**
 * Holds the current tenant context in AsyncLocalStorage so any service down the
 * call stack can read it without threading it through every method signature.
 *
 * Uses Node's built-in AsyncLocalStorage — no third-party dependency. The context
 * is established by TenantContextMiddleware wrapping the request in `run()`.
 */
@Injectable()
export class TenantContextService {
  private readonly als = new AsyncLocalStorage<TenantContext>();

  /** Run `fn` with `context` active for the entire async continuation. */
  run<T>(context: TenantContext, fn: () => T): T {
    return this.als.run(context, fn);
  }

  /** The active context, or undefined outside a tenant-scoped request. */
  get(): TenantContext | undefined {
    return this.als.getStore();
  }

  /**
   * The active context, or throw. Guards against a business-scoped query running
   * outside a tenant scope (which would otherwise hit RLS and return zero rows —
   * failing closed, but we want a loud error, not silent emptiness).
   */
  getRequired(): TenantContext {
    const ctx = this.als.getStore();
    if (!ctx) {
      throw new InternalServerErrorException(
        'No tenant context — a business-scoped operation ran outside withTenant().',
      );
    }
    return ctx;
  }
}
