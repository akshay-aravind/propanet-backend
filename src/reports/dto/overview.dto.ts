import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export class OverviewQueryDto {
  /** Which side of the business to report on. Defaults to buyer (procurement). */
  @IsOptional()
  @IsIn(['buyer', 'supplier'])
  role?: 'buyer' | 'supplier';

  /**
   * Reporting window. Capped at a year: anything longer is a data-export question,
   * not a dashboard one, and would have this scanning the whole order history.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  windowDays?: number;
}
