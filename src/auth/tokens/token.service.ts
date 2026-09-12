import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';

// @nestjs/jwt types expiresIn as the `ms` StringValue template, not a plain string,
// so config-sourced values need a narrowing cast at the boundary.
type ExpiresIn = JwtSignOptions['expiresIn'];

/**
 * Mints and verifies the three token audiences. Each audience answers a different
 * question and is verified with a strict `aud` claim, so an identity token can never
 * be replayed as a tenant-access token even though they share a signing secret.
 *
 * (Splitting the signing secret per audience is a later hardening step; the strict
 * audience check already prevents cross-use, since only this service issues tokens.)
 */
export const TOKEN_AUDIENCE = {
  identity: 'propanet-identity', // proves "who the human is" — grants access to nothing
  api: 'propanet-api', // tenant-scoped authority for /api/v1
  platform: 'propanet-platform', // Propanet staff for /platform/v1
} as const;

export interface IdentityClaims {
  sub: string; // userId
  email: string;
}

export interface TenantAccessClaims {
  sub: string; // userId
  bid: string; // businessId
  mid: string; // membershipId
  pv: number; // permsVersion
}

export interface PlatformClaims {
  sub: string; // employeeId
  email: string;
}

@Injectable()
export class TokenService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  private get secret(): string {
    return this.config.get<string>('jwtSecret') as string;
  }

  private ttl(key: string): ExpiresIn {
    return this.config.get<string>(key) as ExpiresIn;
  }

  signIdentity(userId: string, email: string): string {
    return this.jwt.sign({ email } satisfies Omit<IdentityClaims, 'sub'>, {
      secret: this.secret,
      subject: userId,
      audience: TOKEN_AUDIENCE.identity,
      expiresIn: this.ttl('identityTokenTtl'),
    });
  }

  signTenantAccess(claims: TenantAccessClaims): string {
    const { sub, ...rest } = claims;
    return this.jwt.sign(rest, {
      secret: this.secret,
      subject: sub,
      audience: TOKEN_AUDIENCE.api,
      expiresIn: this.ttl('accessTokenTtl'),
    });
  }

  signPlatform(employeeId: string, email: string): string {
    return this.jwt.sign(
      { email },
      {
        secret: this.secret,
        subject: employeeId,
        audience: TOKEN_AUDIENCE.platform,
        expiresIn: this.ttl('platformTokenTtl'),
      },
    );
  }

  verifyIdentity(token: string): IdentityClaims {
    return this.verify<IdentityClaims>(token, TOKEN_AUDIENCE.identity);
  }

  verifyTenantAccess(token: string): TenantAccessClaims {
    return this.verify<TenantAccessClaims>(token, TOKEN_AUDIENCE.api);
  }

  verifyPlatform(token: string): PlatformClaims {
    return this.verify<PlatformClaims>(token, TOKEN_AUDIENCE.platform);
  }

  private verify<T extends object>(token: string, audience: string): T {
    try {
      return this.jwt.verify<T>(token, { secret: this.secret, audience });
    } catch {
      // Never leak whether it was expired vs malformed vs wrong-audience.
      throw new UnauthorizedException('Invalid or expired token');
    }
  }
}
