import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { EmployeeStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { verifySecret } from '../auth/passwords';
import { TokenService } from '../auth/tokens/token.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { PlatformLoginDto } from './dto/platform-login.dto';

/**
 * Staff authentication — entirely separate from customer login.
 *
 * Separate table (`employees`), separate endpoint, separate token audience
 * (`propanet-platform`). A customer token can never reach a staff route and a staff
 * token can never reach the tenant API, because the audience is verified strictly on
 * both sides. There is deliberately no "register" here: staff accounts are
 * provisioned, not self-served.
 *
 * NOT YET IMPLEMENTED, and it matters: MFA. Staff can read across every tenant on
 * the platform, which is exactly the account that should not be protected by a
 * password alone. Tracked in docs/ROADMAP.md.
 */
@Injectable()
export class PlatformAuthService {
  private readonly logger = new Logger(PlatformAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly context: PlatformContextService,
  ) {}

  async login(dto: PlatformLoginDto) {
    const email = dto.email.trim().toLowerCase();

    // Identical generic error for every failure mode — no enumeration of who works
    // at Propanet.
    const employee = await this.prisma.employee.findUnique({
      where: { email },
      select: { id: true, email: true, password: true, status: true },
    });
    // Compared even when the email is unknown, so response time does not reveal
    // who has a staff account either.
    const ok = await verifySecret(dto.password, employee?.password);
    if (!employee || !ok || employee.status !== EmployeeStatus.ACTIVE) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Staff sign-in is worth a log line on its own: it is the account that can see
    // every tenant, so "who logged into the admin console and when" is something an
    // operator will eventually need to answer.
    this.logger.log(`Platform sign-in: ${employee.email}`);

    return {
      accessToken: this.tokens.signPlatform(employee.id, employee.email),
      employee: { id: employee.id, email: employee.email },
    };
  }

  /** The signed-in staff member, with the permissions the middleware resolved. */
  me() {
    const { employeeId, email, permissions } = this.context.getRequired();
    return { id: employeeId, email, permissions: [...permissions] };
  }
}
