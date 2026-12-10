import { ForbiddenException, Injectable } from '@nestjs/common';
import { TenantContextService } from '../tenant/tenant-context.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { AuthResource, can } from './can';
import { Grant, RoleScope } from './grant';

/**
 * Most grants held in memory at once. Entries are small, but the key space is every
 * membership times every permsVersion it ever had, so an unbounded map only grows for
 * the life of the process. Past this size the oldest entry is dropped; a dropped
 * grant is simply re-resolved (one query) on its next use.
 */
const MAX_CACHED_GRANTS = 10_000;

/**
 * Resolves and caches authorization grants, and is the entry point services use to
 * ask "may the current caller do X". Permission lists are never put in the JWT, so
 * a revoked permission takes effect on the next request — the token carries only a
 * `permsVersion`, and the middleware rejects a token whose version is stale.
 */
@Injectable()
export class AuthzService {
  // Keyed by `${membershipId}:${permsVersion}`. A role/scope change bumps
  // permsVersion, so the stale entry is simply never read again.
  private readonly cache = new Map<string, Grant>();

  constructor(
    private readonly context: TenantContextService,
    private readonly tenantDb: TenantDbService,
  ) {}

  /** Boolean check for the current caller against a permission (+ optional resource). */
  async can(permission: string, resource?: AuthResource): Promise<boolean> {
    const grant = await this.getGrant();
    return can(grant, permission, resource);
  }

  /** Assert the current caller has a permission, or throw 403. */
  async assert(permission: string, resource?: AuthResource): Promise<void> {
    if (!(await this.can(permission, resource))) {
      throw new ForbiddenException('Insufficient permissions');
    }
  }

  /** Resolve the current caller's grant, from cache or the database. */
  async getGrant(): Promise<Grant> {
    const ctx = this.context.getRequired();
    const key = `${ctx.membershipId}:${ctx.permsVersion}`;

    const cached = this.cache.get(key);
    if (cached) return cached;

    const grant = await this.resolve(
      ctx.membershipId,
      ctx.businessId,
      ctx.permsVersion,
    );
    // A Map iterates in insertion order, so its first key is the oldest entry.
    if (this.cache.size >= MAX_CACHED_GRANTS) {
      const [oldest] = this.cache.keys();
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, grant);
    return grant;
  }

  /** Invalidate a membership's cached grants (e.g. after a role change). */
  invalidate(membershipId: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${membershipId}:`)) this.cache.delete(key);
    }
  }

  private async resolve(
    membershipId: string,
    businessId: string,
    permsVersion: number,
  ): Promise<Grant> {
    // Runs inside the tenant transaction. Explicit businessId filter + RLS backstop
    // ensure only this business's role assignments are resolved (the included
    // system-template roles are world-readable by design).
    const membershipRoles = await this.tenantDb.withTenant((tx) =>
      tx.membershipRole.findMany({
        where: { membershipId, businessId },
        include: { role: { include: { permissions: true } } },
      }),
    );

    const union = new Set<string>();
    const roleScopes: RoleScope[] = [];

    for (const mr of membershipRoles) {
      const perms = new Set<string>();
      for (const rp of mr.role.permissions) {
        perms.add(rp.permissionCode);
        union.add(rp.permissionCode);
      }
      roleScopes.push({
        permissions: perms,
        scope: (mr.scope as Record<string, unknown> | null) ?? null,
      });
    }

    return {
      membershipId,
      businessId,
      permsVersion,
      permissions: union,
      roleScopes,
    };
  }
}
