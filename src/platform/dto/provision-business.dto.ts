import { MembershipStatus } from '@prisma/client';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Minimum length for a staff-chosen password.
 *
 * Higher than the usual eight because these are handed over verbally or by message
 * and then often kept: the operator typing it is the weakest link in the chain, and
 * length is the only property that can be enforced without guessing at their intent.
 */
export const MIN_CHOSEN_PASSWORD_LENGTH = 12;

/**
 * The first user of a business. Required, because a business nobody can sign into is
 * not an onboarded customer — it is a row.
 */
export class ProvisionOwnerDto {
  @IsEmail()
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  /**
   * An explicit first password, for deployments with no mail service where the
   * operator is reading the credential out over the phone.
   *
   * Omit it and one is generated, which stays the default everywhere in the UI: a
   * chosen password is only ever as good as the person choosing it, and the same
   * operator onboarding twenty customers tends to choose the same one twenty times.
   * Either way the value is returned exactly once and persisted only as a hash.
   *
   * Ignored when the email already has a Propanet login — see the service. Identity
   * is global, so honouring it there would let one tenant's onboarding change a
   * password that another tenant's user relies on.
   */
  @IsOptional()
  @IsString()
  @MinLength(MIN_CHOSEN_PASSWORD_LENGTH)
  @MaxLength(128)
  password?: string;
}

export class ProvisionBusinessDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  /** Optional explicit slug; otherwise derived from the name. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'slug must be lowercase alphanumeric with single hyphens',
  })
  slug?: string;

  // What the business may do. Unlike the old self-serve signup, this is Propanet's
  // decision at onboarding time — a customer never asserts its own capabilities.
  @IsOptional()
  @IsBoolean()
  canBuy?: boolean;

  @IsOptional()
  @IsBoolean()
  canSell?: boolean;

  // Trading profile, as much of it as the salesperson has. The business can complete
  // the rest itself later.
  @IsOptional()
  @IsString()
  @MaxLength(200)
  legalName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  taxId?: string;

  @IsOptional()
  @IsEmail()
  contactEmail?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  contactPhone?: string;

  // Registered address. Shipping and invoicing both need it, so it is worth asking
  // for while the salesperson still has the customer on the phone — but none of it
  // is required: a business can complete its own profile later.
  @IsOptional()
  @IsString()
  @MaxLength(200)
  addressLine1?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  addressLine2?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  postalCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  country?: string;

  @ValidateNested()
  @Type(() => ProvisionOwnerDto)
  owner!: ProvisionOwnerDto;

  /** The access request this came from, so the onboarding funnel closes itself. */
  @IsOptional()
  @IsString()
  accessRequestId?: string;
}

/** Add a person to an existing business. */
export class ProvisionUserDto {
  @IsEmail()
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  /** A system role template, or a role this business authored. */
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  roleName!: string;

  /** An explicit first password. See ProvisionOwnerDto.password. */
  @IsOptional()
  @IsString()
  @MinLength(MIN_CHOSEN_PASSWORD_LENGTH)
  @MaxLength(128)
  password?: string;
}

/**
 * Edit a person's access to one business. Every field is optional and independent;
 * sending none of them is rejected by the service rather than silently doing nothing.
 */
export class UpdateProvisionedUserDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsEnum(MembershipStatus)
  status?: MembershipStatus;

  /**
   * Replaces the member's roles wholesale rather than adding to them. "Set their
   * roles to this" is what an admin screen actually means, and an add-only endpoint
   * leaves no way to take a role back.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  roleNames?: string[];

  /** Issue a newly generated password, returned once in the response. */
  @IsOptional()
  @IsBoolean()
  resetPassword?: boolean;

  /**
   * Reset to this password instead of a generated one. Implies resetPassword.
   *
   * Unlike the create paths, this one DOES apply to an account that already exists —
   * resetting is the whole point. That makes it the sharpest endpoint in the console:
   * it changes the credential of a global identity that may belong to several
   * businesses, so it is gated on platform.user.manage and lands in the audit trail.
   */
  @IsOptional()
  @IsString()
  @MinLength(MIN_CHOSEN_PASSWORD_LENGTH)
  @MaxLength(128)
  newPassword?: string;
}
