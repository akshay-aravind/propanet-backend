import { ProductStatus } from '@prisma/client';
import {
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Max,
  Min,
  MinLength,
} from 'class-validator';
import { MAX_MONEY, MAX_STOCK, MONEY_DECIMALS } from '../../common/limits';

/** A lead time past a year is a typo, not a supply promise. */
const MAX_LEAD_TIME_DAYS = 365;

/**
 * What a supplier may change on a product Propanet has assigned it: its own code and
 * the terms it offers — price, stock, minimum, lead time, validity — and whether it
 * is offering it at all. What the goods ARE (name, category, unit, description,
 * images) is the catalogue's and is changed by Propanet; a field not listed here is
 * refused (forbidNonWhitelisted).
 */
export class UpdateProductDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  sku?: string;

  /** The supplier's price per unit TO PROPANET. */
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

  /** The smallest quantity the supplier will supply against one order. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_STOCK)
  minOrderQuantity?: number;

  /** Days from Propanet's purchase order to delivery. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_LEAD_TIME_DAYS)
  leadTimeDays?: number | null;

  /**
   * The offer lapses after this date and Propanet stops sourcing from it. Send
   * null to make it open-ended again.
   */
  @IsOptional()
  @IsDateString()
  validUntil?: string | null;

  /**
   * The seller's offering intent. `listed` is never accepted from the client — it is
   * recomputed server-side from this, the offer's validity and the business's standing.
   */
  @IsOptional()
  @IsEnum(ProductStatus)
  status?: ProductStatus;
}
