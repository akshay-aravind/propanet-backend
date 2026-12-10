import { OrderStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

export class ListOrdersQueryDto {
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
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  /** Matched against the order reference ("ORD-00042"). */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  search?: string;

  /**
   * Accepted for older clients and ignored: orders are always the caller's own
   * purchases. A seller's side of a sale is a purchase order
   * (/api/v1/purchase-orders), not a view of the buyer's order.
   */
  @IsOptional()
  @IsIn(['buyer'])
  role?: 'buyer';
}
