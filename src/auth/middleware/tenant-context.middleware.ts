import {
  Injectable,
  NestMiddleware,
  UnauthorizedException,
} from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { BusinessStatus, MembershipStatus, UserStatus } from '@prisma/client';
import { TokenService } from '../tokens/token.service';
import { extractBearer } from '../tokens/bearer';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { TenantDbService } from '../../tenant/tenant-db.service';

/**
 * Establishes the tenant context for every /api/v1 request. This is the single place
 * a tenant identity is resolved — from the verified JWT only, never from a URL, query
 * string, or header.
 *
 * It also re-checks the membership against the database on every request:
 *   - the membership must still be ACTIVE (revocation takes effect immediately), and
 *   - its permsVersion must match the token's (a role/scope change bumps the counter,
 *     invalidating outstanding tokens and forcing a re-exchange).
 *
 * On success it opens the AsyncLocalStorage scope that wraps the rest of the request,
 * so every downstream service sees the tenant without it being threaded through.
 */
@Injectable()
export class TenantContextMiddleware implements NestMiddleware {
  constructor(
    private readonly tokens: TokenService,
    private readonly tenantDb: TenantDbService,
    private readonly context: TenantContextService,
  ) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const token = extractBearer(req);
      if (!token) throw new UnauthorizedException('Missing bearer token');

      const claims = this.tokens.verifyTenantAccess(token);

      // Re-validate the membership under its own business scope (RLS-safe read).
      // The business and the person must still be in good standing too: suspending
      // a business delists its catalogue, and without this its people could keep
      // placing orders and moving fulfilment until their tokens aged out.
      const membership = await this.tenantDb.runWithBusiness(claims.bid, (tx) =>
        tx.membership.findFirst({
          where: {
            id: claims.mid,
            businessId: claims.bid,
            status: MembershipStatus.ACTIVE,
            business: { status: BusinessStatus.ACTIVE },
            user: { status: UserStatus.ACTIVE },
          },
          select: {
            userId: true,
            permsVersion: true,
            business: { select: { canBuy: true, canSell: true } },
          },
        }),
      );

      if (
        !membership ||
        membership.userId !== claims.sub ||
        membership.permsVersion !== claims.pv
      ) {
        // Membership gone/suspended, or perms changed since the token was minted.
        throw new UnauthorizedException('Session no longer valid');
      }

      this.context.run(
        {
          userId: claims.sub,
          businessId: claims.bid,
          membershipId: claims.mid,
          permsVersion: claims.pv,
          canBuy: membership.business.canBuy,
          canSell: membership.business.canSell,
        },
        () => next(),
      );
    } catch (err) {
      next(err);
    }
  }
}
