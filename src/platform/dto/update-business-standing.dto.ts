import { BusinessStatus } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

/**
 * A business's standing and capability — the platform's call, never the tenant's.
 * Changing `status` or `canSell` recomputes every one of its product listings, so
 * this is the lever that pulls a suspended seller off the marketplace.
 */
export class UpdateBusinessStandingDto {
  @IsOptional()
  @IsEnum(BusinessStatus)
  status?: BusinessStatus;

  @IsOptional()
  @IsBoolean()
  canBuy?: boolean;

  @IsOptional()
  @IsBoolean()
  canSell?: boolean;

  /** Recorded in the tenant's own audit feed — suspensions must be explicable. */
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason!: string;
}
