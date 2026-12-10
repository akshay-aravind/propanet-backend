import { Transform } from 'class-transformer';
import {
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  MAX_ID_LENGTH,
  MAX_MONEY,
  MAX_STOCK,
  MONEY_DECIMALS,
} from '../../common/limits';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Why Propanet is blocking an offer. Shown to the supplier. */
export class BlockOfferDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason!: string;
}

/**
 * Give a seller a catalogue product to sell, on terms agreed with it: what it charges
 * Propanet, how many it has, its own code. The same as approving its product request
 * for an existing product — for a seller Propanet is setting up itself.
 */
export class AssignOfferDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ID_LENGTH)
  businessId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ID_LENGTH)
  catalogProductId!: string;

  /** The seller's own code for it. Unique among its products. */
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  sku!: string;

  /** The seller's price per unit to Propanet. */
  @IsNumber(MONEY_DECIMALS)
  @Min(0.01)
  @Max(MAX_MONEY)
  price!: number;

  @IsInt()
  @Min(0)
  @Max(MAX_STOCK)
  stock!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_STOCK)
  minOrderQuantity?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  leadTimeDays?: number;
}
