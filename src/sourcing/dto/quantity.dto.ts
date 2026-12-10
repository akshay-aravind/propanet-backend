import { Type } from 'class-transformer';
import { IsInt, Max, Min } from 'class-validator';
import { MAX_LINE_QUANTITY } from '../../common/limits';

/** `?quantity=` on a price-for-quantity read. Whole units, at least one. */
export class QuantityQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_LINE_QUANTITY)
  quantity!: number;
}
