import { PricingMethod } from '@prisma/client';
import { IsEnum, IsNumber, Max, Min } from 'class-validator';
import { MAX_MONEY } from './limits';

/**
 * How Propanet prices from a supplier cost (see pricing.ts). Shared by catalogue
 * pricing and quote pricing, which use the same calculator.
 */
export class PricingDto {
  @IsEnum(PricingMethod)
  method!: PricingMethod;

  /** The price (MANUAL), a percentage, or an amount — per `method`. */
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-MAX_MONEY)
  @Max(MAX_MONEY)
  value!: number;
}
