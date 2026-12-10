import { CatalogProductStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { MAX_ID_LENGTH, MAX_MONEY, MONEY_DECIMALS } from '../../common/limits';
import { PricingDto } from '../../common/pricing.dto';
import { ProductTemplateDto } from '../../common/product-template.dto';

/** A whitespace-only category trims to '' and fails MinLength. */
const trimString = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class ListCatalogAdminQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;

  /** Matched against the name and Propanet's code. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsEnum(CatalogProductStatus)
  status?: CatalogProductStatus;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;
}

/**
 * Catalogue images are Propanet's: https URLs Propanet controls. A supplier's own
 * image host would see every buyer who opened the product (architecture review §4),
 * so creating from an offer does not copy the supplier's images.
 */
class CatalogFieldsDto extends ProductTemplateDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(24)
  unit?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsUrl({ protocols: ['https'], require_protocol: true }, { each: true })
  images?: string[];
}

export class CreateCatalogProductDto extends CatalogFieldsDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  /** Every product has one. Trimmed: buyers are limited by exact category name. */
  @Transform(trimString)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  category!: string;

  /** The supplier offer that supplies it; its cost is the pricing basis. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  offerId?: string;

  @ValidateNested()
  @Type(() => PricingDto)
  pricing!: PricingDto;

  /** DRAFT (default) or ACTIVE — listed to buyers straight away. */
  @IsOptional()
  @IsEnum([CatalogProductStatus.DRAFT, CatalogProductStatus.ACTIVE], {
    message: 'status must be DRAFT or ACTIVE',
  })
  status?: CatalogProductStatus;
}

/** Edit what buyers see. Send only what changed. */
export class UpdateCatalogProductDto extends CatalogFieldsDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  category?: string;

  @IsOptional()
  @IsEnum(CatalogProductStatus)
  status?: CatalogProductStatus;
}

/**
 * Reprice a catalogue product. The result is stored; buyers are charged it from the
 * next basket read, and no order, quote or invoice already made changes.
 */
export class PriceCatalogProductDto extends PricingDto {
  /** The offer whose cost to price from. Defaults to the preferred offer. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  costOfferId?: string;

  /**
   * The price the editor was looking at. If it has changed since, the reprice is
   * refused (409) rather than silently overwriting a colleague's decision.
   */
  @IsOptional()
  @IsNumber(MONEY_DECIMALS)
  @Min(0)
  @Max(MAX_MONEY)
  expectedPrice?: number;
}

export class MapOfferDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ID_LENGTH)
  offerId!: string;
}

export class PreferredOfferDto {
  /** Null clears the preference: routing then takes the cheapest eligible offer. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  offerId?: string | null;
}
