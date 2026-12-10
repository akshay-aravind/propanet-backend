import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** A barcode, digits only (spaces and dashes typed with it are dropped). */
const digits = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/[\s-]/g, '') : value;

/** One line of a product's specification: "Origin" — "UAE". */
export class SpecificationDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  label!: string;

  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  value!: string;
}

/** The fields that identify a product, shared by catalogue products and requests. */
export const TEMPLATE_LIMITS = { specifications: 20 } as const;

export class ProductIdentityDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(80)
  brand?: string;

  /** How it is packed, e.g. "12 × 500 ml" or "25 kg sack". */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(60)
  packSize?: string;

  /** The barcode (GTIN-8/12/13/14). Empty clears it. */
  @IsOptional()
  @Transform(digits)
  @Matches(/^(\d{8}|\d{12}|\d{13}|\d{14})?$/, {
    message: 'gtin must be an 8, 12, 13 or 14 digit barcode',
  })
  gtin?: string;
}

/** The identity plus the specification list: a catalogue product's template. */
export class ProductTemplateDto extends ProductIdentityDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(TEMPLATE_LIMITS.specifications)
  @ValidateNested({ each: true })
  @Type(() => SpecificationDto)
  specifications?: SpecificationDto[];
}

/** '' (cleared) → null, for storing. */
export const orNull = (value: string | undefined) =>
  value === undefined ? undefined : value === '' ? null : value;
