import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { TokenService } from './tokens/token.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';

const BCRYPT_ROUNDS = 10;

/**
 * Identity-plane authentication: register/login a person, list the businesses they
 * belong to, and exchange an identity token for a tenant-scoped access token.
 *
 * Identity proves "who". It grants access to nothing on its own — authority comes
 * only from a membership, minted into a separate access token per business.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService, // identity-plane tables (users, sessions)
    private readonly tenantDb: TenantDbService, // memberships (RLS) via runAsUser
    private readonly tokens: TokenService,
    private readonly config: ConfigService,
  ) {}

  async register(dto: RegisterDto) {
    const email = dto.email.trim().toLowerCase();
    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);

    try {
      const user = await this.prisma.user.create({
        data: { email, password: passwordHash },
        select: { id: true, email: true, createdAt: true },
      });
      return user;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        // Same generic response whether or not the email exists — no enumeration.
        throw new UnauthorizedException('Registration failed');
      }
      throw error;
    }
  }

  async login(dto: LoginDto) {
    const email = dto.email.trim().toLowerCase();

    // Identical generic error for "no such user" and "wrong password" — never
    // reveal which, to prevent user enumeration.
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) throw new UnauthorizedException('Invalid credentials');

    const ok = await bcrypt.compare(dto.password, user.password);
    if (!ok) throw new UnauthorizedException('Invalid credentials');

    const identityToken = this.tokens.signIdentity(user.id, user.email);
    const refreshToken = await this.issueRefreshToken(user.id);

    return {
      identityToken,
      refreshToken,
      user: { id: user.id, email: user.email },
    };
  }

  /** The businesses this user can act as. The identity token authorizes only this. */
  async listMemberships(userId: string) {
    const memberships = await this.tenantDb.runAsUser(userId, (tx) =>
      tx.membership.findMany({
        where: { userId, status: { in: ['ACTIVE', 'INVITED'] } },
        select: {
          id: true,
          status: true,
          business: {
            // canBuy/canSell let the client pick the right workspace (buyer vs
            // seller) after token exchange. They are capability flags, not authority
            // — real authorization still comes from the membership's permissions.
            select: {
              id: true,
              slug: true,
              name: true,
              status: true,
              canBuy: true,
              canSell: true,
            },
          },
        },
      }),
    );
    return memberships;
  }

  /**
   * Trade an identity token for a tenant-scoped access token. Requires an ACTIVE
   * membership in the target business. The token carries the membership's current
   * permsVersion so the tenant middleware can reject it the instant a role changes.
   */
  async exchangeToken(userId: string, businessId: string) {
    const membership = await this.tenantDb.runAsUser(userId, (tx) =>
      tx.membership.findFirst({
        where: { userId, businessId, status: 'ACTIVE' },
        select: { id: true, permsVersion: true },
      }),
    );

    // Generic error: don't distinguish "no such business" from "not a member".
    if (!membership)
      throw new UnauthorizedException('No access to that business');

    const accessToken = this.tokens.signTenantAccess({
      sub: userId,
      bid: businessId,
      mid: membership.id,
      pv: membership.permsVersion,
    });

    return { accessToken };
  }

  /** Rotate a refresh token: validate, revoke the old session, issue a new one. */
  async refresh(rawToken: string) {
    const session = await this.validateRefreshToken(rawToken);

    const [identityToken, refreshToken] = await Promise.all([
      Promise.resolve(
        this.tokens.signIdentity(session.user.id, session.user.email),
      ),
      this.rotateRefreshToken(session.id, session.user.id),
    ]);

    return { identityToken, refreshToken };
  }

  /** Revoke the session behind a refresh token (idempotent, generic on failure). */
  async logout(rawToken: string) {
    const parsed = this.parseRefreshToken(rawToken);
    if (parsed) {
      await this.prisma.session.updateMany({
        where: { id: parsed.sessionId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return { message: 'Logged out' };
  }

  // ── refresh token helpers ───────────────────────────────────────────────────
  // A refresh token is `<sessionId>.<secret>`. Only a bcrypt hash of the secret is
  // stored, so a database leak does not expose usable tokens; the sessionId lets us
  // find the row to compare against.

  private async issueRefreshToken(userId: string): Promise<string> {
    const secret = crypto.randomBytes(32).toString('hex');
    const tokenHash = await bcrypt.hash(secret, BCRYPT_ROUNDS);
    const expiresAt = new Date();
    expiresAt.setDate(
      expiresAt.getDate() + this.config.get<number>('refreshTokenTtlDays')!,
    );

    const session = await this.prisma.session.create({
      data: { userId, tokenHash, expiresAt },
      select: { id: true },
    });
    return `${session.id}.${secret}`;
  }

  private async rotateRefreshToken(
    sessionId: string,
    userId: string,
  ): Promise<string> {
    await this.prisma.session.update({
      where: { id: sessionId },
      data: { revokedAt: new Date() },
    });
    return this.issueRefreshToken(userId);
  }

  private parseRefreshToken(
    raw: string,
  ): { sessionId: string; secret: string } | null {
    const idx = raw.indexOf('.');
    if (idx <= 0 || idx === raw.length - 1) return null;
    return { sessionId: raw.slice(0, idx), secret: raw.slice(idx + 1) };
  }

  private async validateRefreshToken(raw: string) {
    const parsed = this.parseRefreshToken(raw);
    if (!parsed) throw new UnauthorizedException('Invalid refresh token');

    const session = await this.prisma.session.findUnique({
      where: { id: parsed.sessionId },
      include: { user: { select: { id: true, email: true } } },
    });

    if (
      !session ||
      session.revokedAt !== null ||
      session.expiresAt.getTime() < Date.now()
    ) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const ok = await bcrypt.compare(parsed.secret, session.tokenHash);
    if (!ok) throw new UnauthorizedException('Invalid refresh token');

    return session;
  }
}
