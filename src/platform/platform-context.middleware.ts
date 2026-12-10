import {
  Injectable,
  NestMiddleware,
  UnauthorizedException,
} from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { EmployeeStatus } from '@prisma/client';
import { TokenService } from '../auth/tokens/token.service';
import { extractBearer } from '../auth/tokens/bearer';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformContextService } from '../tenant/platform-context.service';

/**
 * Establishes the staff context for every /platform/v1 request — the platform-plane
 * twin of TenantContextMiddleware, and deliberately built the same way.
 *
 * Like its tenant counterpart it re-checks the principal against the database on
 * every request rather than trusting the token's claims:
 *   - the employee must still exist and be ACTIVE, so revoking staff access takes
 *     effect immediately rather than whenever their token happens to expire;
 *   - their platform permissions are re-read, so a role change lands on the next
 *     request.
 *
 * Employees are read through the raw Prisma client: `employees` and the platform_*
 * tables are platform-plane, carry no business_id, and are not under RLS (they are
 * in check:rls's known-non-tenant list). There is no tenant scope to set here.
 */
@Injectable()
export class PlatformContextMiddleware implements NestMiddleware {
  constructor(
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
    private readonly context: PlatformContextService,
  ) {}

  async use(req: Request, _res: Response, next: NextFunction): Promise<void> {
    try {
      const token = extractBearer(req);
      if (!token) throw new UnauthorizedException('Missing bearer token');

      const claims = this.tokens.verifyPlatform(token);

      const employee = await this.prisma.employee.findFirst({
        where: { id: claims.sub, status: EmployeeStatus.ACTIVE },
        select: {
          id: true,
          email: true,
          roles: {
            select: {
              role: {
                select: { permissions: { select: { permissionCode: true } } },
              },
            },
          },
        },
      });

      if (!employee) {
        // Suspended or deleted since the token was minted.
        throw new UnauthorizedException('Session no longer valid');
      }

      const permissions = new Set<string>();
      for (const employeeRole of employee.roles) {
        for (const rp of employeeRole.role.permissions) {
          permissions.add(rp.permissionCode);
        }
      }

      this.context.run(
        { employeeId: employee.id, email: employee.email, permissions },
        () => next(),
      );
    } catch (err) {
      next(err);
    }
  }
}
