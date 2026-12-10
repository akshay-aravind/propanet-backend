import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

/**
 * The catalogue categories a buying business may buy from. An empty list lifts the
 * restriction: the business shops the whole catalogue again.
 *
 * Each name is matched exactly against catalog_products.category (after trimming),
 * the same 100-character bound the catalogue itself accepts.
 */
export class UpdateCatalogCategoriesDto {
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MinLength(1, { each: true })
  @MaxLength(100, { each: true })
  categories!: string[];

  /** Recorded in the customer's audit feed beside the change. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
