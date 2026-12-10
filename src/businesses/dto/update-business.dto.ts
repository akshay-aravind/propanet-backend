import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * The trading profile a business completes after onboarding.
 *
 * Note what is NOT here: `canBuy`, `canSell` and `status`. Those are capability and
 * standing — the platform's call, not the tenant's — and are changed only through
 * the staff API. A business must not be able to grant itself the right to sell, or
 * to lift its own suspension, by PATCHing its own profile.
 */
export class UpdateBusinessDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  legalName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  taxId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  contactEmail?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  contactPhone?: string;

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
  @MaxLength(100)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  country?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  postalCode?: string;
}
