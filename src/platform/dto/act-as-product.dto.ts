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

/**
 * Correct a supplier's price or stock on one of its products, as Propanet, under an
 * active write grant — the supplier asked support to fix a figure.
 *
 * Update only. A supplier's products come from approved product requests, so support
 * never creates one; and what the goods are is the catalogue's, changed there.
 */
export class ActAsProductDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ID_LENGTH)
  businessId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ID_LENGTH)
  productId!: string;

  /** The supplier's price per unit to Propanet. */
  @IsOptional()
  @IsNumber(MONEY_DECIMALS)
  @Min(0)
  @Max(MAX_MONEY)
  price?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_STOCK)
  stock?: number;
}
