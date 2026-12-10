import { Type } from 'class-transformer';
import {
  IsDateString,
  IsNumber,
  IsOptional,
  Max,
  Min,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { MAX_MONEY, MONEY_DECIMALS } from '../../common/limits';

/**
 * A delivery address supplied with the order. Stored as JSON on the order rather
 * than normalised into a table: it is a point-in-time snapshot of where THIS
 * delivery goes, and must not change retroactively when the buyer later edits their
 * business profile.
 */
export class ShippingAddressDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  line1!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  line2?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  city!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  country?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  postalCode?: string;
}

export class CheckoutDto {
  /** Omit to use the address on the buyer's business profile. */
  @IsOptional()
  @ValidateNested()
  @Type(() => ShippingAddressDto)
  shippingAddress?: ShippingAddressDto;

  @IsOptional()
  @IsDateString()
  expectedDeliveryAt?: string;

  /**
   * Delivery instructions. Kept on the order, and handed to the fulfilling supplier
   * with the delivery address on its purchase order — so the supplier reads them,
   * like the address, and nothing else the buyer typed.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /**
   * The basket total (with tax) the buyer was shown. Not a price — the server prices
   * everything itself — but a guard: when given and the basket now costs something
   * else (an offer sold out, Propanet repriced), checkout refuses with 409 instead of
   * charging a total the buyer never saw.
   */
  @IsOptional()
  @IsNumber(MONEY_DECIMALS)
  @Min(0)
  @Max(MAX_MONEY)
  expectedTotal?: number;
}
