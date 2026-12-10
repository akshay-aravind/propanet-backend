import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BusinessStatus, MembershipStatus, UserStatus } from '@prisma/client';
import * as crypto from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { TenantDbService } from '../tenant/tenant-db.service';
import { TokenService } from './tokens/token.service';
import { LoginDto } from './dto/login.dto';
import { hashSecret, verifySecret } from './passwords';

/**
 * Identity-plane authentication: sign a person in, list the businesses they belong
 * to, and exchange an identity token for a tenant-scoped access token.
 *
 * Identity proves "who". It grants access to nothing on its own — authority comes
 * only from a membership, minted into a separate access token per business.
 *
 * Accounts are not created here. Propanet provisions every user
 * (PlatformProvisioningService), so by the time anyone reaches this file they have
 * been given an email and a password by a staff member.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService, // identity-plane tables (users, sessions)
    private readonly tenantDb: TenantDbService, // memberships (RLS) via runAsUser
    private readonly tokens: TokenService,
    private readonly config: ConfigService,
  ) {}

  async login(dto: LoginDto) {
    const email = dto.email.trim().toLowerCase();

    // Identical generic error for "no such user" and "wrong password" — never
    // reveal which, to prevent user enumeration.
    const user = await this.prisma.user.findUnique({ where: { email } });

    // Compared even when the email is unknown, so timing does not reveal which
    // emails have accounts. A suspended identity fails exactly like a wrong password.
    const ok = await verifySecret(dto.password, user?.password);
    if (!user || !ok || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('Invalid credentials');
    }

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
        where: {
          userId,
          status: { in: [MembershipStatus.ACTIVE, MembershipStatus.INVITED] },
        },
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
   * membership in an ACTIVE business — a suspended business keeps its data but its
   * people can no longer act for it. The token carries the membership's current
   * permsVersion so the tenant middleware can reject it the instant a role changes.
   */
  async exchangeToken(userId: string, businessId: string) {
    const membership = await this.tenantDb.runAsUser(userId, (tx) =>
      tx.membership.findFirst({
        where: {
          userId,
          businessId,
          status: MembershipStatus.ACTIVE,
          business: { status: BusinessStatus.ACTIVE },
          user: { status: UserStatus.ACTIVE },
        },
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

    // Rotate first: if this request lost a race for the same token, it must not walk
    // away with an identity token either.
    const refreshToken = await this.rotateRefreshToken(
      session.id,
      session.user.id,
    );
    const identityToken = this.tokens.signIdentity(
      session.user.id,
      session.user.email,
    );

    return { identityToken, refreshToken };
  }

  /**
   * Revoke the session behind a refresh token (idempotent, generic on failure).
   *
   * The secret is verified, not just the session id: the id is the public half of
   * the token, and revoking on it alone would let anyone who saw one sign someone
   * else out.
   */
  async logout(rawToken: string) {
    const parsed = this.parseRefreshToken(rawToken);
    if (parsed) {
      const session = await this.prisma.session.findUnique({
        where: { id: parsed.sessionId },
        select: { tokenHash: true, revokedAt: true },
      });
      if (
        session &&
        session.revokedAt === null &&
        (await verifySecret(parsed.secret, session.tokenHash))
      ) {
        await this.prisma.session.updateMany({
          where: { id: parsed.sessionId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
    }
    return { message: 'Logged out' };
  }

  // ── refresh token helpers ───────────────────────────────────────────────────
  // A refresh token is `<sessionId>.<secret>`. Only a bcrypt hash of the secret is
  // stored, so a database leak does not expose usable tokens; the sessionId lets us
  // find the row to compare against.

  private async issueRefreshToken(userId: string): Promise<string> {
    const secret = crypto.randomBytes(32).toString('hex');
    const tokenHash = await hashSecret(secret);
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

  /**
   * Revoke the presented session and issue its successor.
   *
   * The revoke is a compare-and-set on `revokedAt IS NULL`, not a blind update: two
   * requests racing with the same refresh token both pass validation, and without the
   * condition both would mint a new session — one stolen token becoming two live ones.
   * Only the request that actually flips the row gets a successor.
   */
  private async rotateRefreshToken(
    sessionId: string,
    userId: string,
  ): Promise<string> {
    const { count } = await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (count !== 1) throw new UnauthorizedException('Invalid refresh token');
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
      include: { user: { select: { id: true, email: true, status: true } } },
    });

    if (
      !session ||
      session.revokedAt !== null ||
      session.expiresAt.getTime() < Date.now() ||
      // A suspended identity must not be able to keep minting tokens for a week on
      // the strength of a refresh token issued before the suspension.
      session.user.status !== UserStatus.ACTIVE
    ) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const ok = await verifySecret(parsed.secret, session.tokenHash);
    if (!ok) throw new UnauthorizedException('Invalid refresh token');

    return session;
  }
}
