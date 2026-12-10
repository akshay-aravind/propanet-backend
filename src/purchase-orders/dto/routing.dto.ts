import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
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
  MAX_LINE_QUANTITY,
  MAX_MONEY,
  MONEY_DECIMALS,
} from '../../common/limits';

/**
 * Re-plan an order's sourcing from the live offers, cheapest first. Omit the lines
 * to re-plan every line that can still change.
 */
export class PlanSourcingDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(MAX_ID_LENGTH, { each: true })
  orderLineIds?: string[];
}

/**
 * One share of an order line, chosen by staff: an offer (its supplier and cost come
 * from the offer), or a supplier with no offer at a cost agreed with it. A share
 * given a cost is recorded as verified at that cost — staff agreed it with the
 * supplier; one without stays planned until verified.
 */
export class LineShareDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ID_LENGTH)
  offerId?: string;

  /** Only without an offer: the supplier the cost was agreed with. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ID_LENGTH)
  supplierBusinessId?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_LINE_QUANTITY)
  quantity!: number;

  /** The cost agreed with the supplier. Required without an offer. */
  @IsOptional()
  @IsNumber(MONEY_DECIMALS)
  @Min(0)
  @Max(MAX_MONEY)
  unitCost?: number;
}

/** Replace one line's changeable shares with these. */
export class SetLineSourcingDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => LineShareDto)
  shares!: LineShareDto[];
}

/** Source any units without a supplier and send every share not yet on a purchase order. */
export class RouteOrderDto {
  /** On the buyer's order timeline when the order is accepted. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
