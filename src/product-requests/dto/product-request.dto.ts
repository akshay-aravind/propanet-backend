import { CatalogProductStatus, ProductRequestStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  MAX_ID_LENGTH,
  MAX_MONEY,
  MAX_STOCK,
  MONEY_DECIMALS,
} from '../../common/limits';
import { PricingDto } from '../../common/pricing.dto';
import {
  ProductIdentityDto,
  ProductTemplateDto,
} from '../../common/product-template.dto';

/** A lead time past a year is a typo, not a supply promise. */
const MAX_LEAD_TIME_DAYS = 365;

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * A supplier asking to supply a product: what it is, the supplier's own code for it,
 * and the terms it offers Propanet. Propanet decides which catalogue product it is.
 */
export class CreateProductRequestDto extends ProductIdentityDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  /** The supplier's own code. Unique among its products and open requests. */
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  sku!: string;

  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  category!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  /** The wholesale selling unit — "case", "kg", "unit". */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(24)
  unit?: string;

  /** The supplier's price per unit TO PROPANET. */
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
  @Max(MAX_LEAD_TIME_DAYS)
  leadTimeDays?: number;

  /** Anything Propanet should know — pack sizes, brands, where it ships from. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class ListProductRequestsQueryDto {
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

  @IsOptional()
  @IsEnum(ProductRequestStatus)
  status?: ProductRequestStatus;

  /** Matched against the name and the supplier's code. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;
}

/** A new catalogue product, made for the request being approved. */
export class NewCatalogProductDto extends ProductTemplateDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  category!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(24)
  unit?: string;

  /** How Propanet prices it from the supplier's cost. */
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

/**
 * Approve a request: add the supplier to a catalogue product that already exists
 * (`catalogProductId`), or create a new one (`product`). Exactly one of the two.
 */
export class ApproveProductRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  catalogProductId?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => NewCatalogProductDto)
  product?: NewCatalogProductDto;

  /** Shown to the supplier with the decision. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class RejectProductRequestDto {
  /** Shown to the supplier. */
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  reason!: string;
}
