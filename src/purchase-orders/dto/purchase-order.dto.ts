import { PurchaseOrderStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { MAX_ID_LENGTH } from '../../common/limits';

export class ListPurchaseOrdersQueryDto {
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
  @IsEnum(PurchaseOrderStatus)
  status?: PurchaseOrderStatus;

  /** Matched against the purchase-order reference ("PO-00042"). */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  search?: string;
}

export class ListPlatformPurchaseOrdersQueryDto extends ListPurchaseOrdersQueryDto {
  /** One supplier's purchase orders. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  businessId?: string;

  /** The purchase orders issued for one buyer order (re-routing leaves several). */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  orderId?: string;
}

/**
 * Request a purchase-order move. Whether it is allowed is decided by
 * purchase-order-lifecycle.ts against the purchase order's status and the caller's
 * party; this only carries the intent.
 */
export class TransitionPurchaseOrderDto {
  @IsEnum(PurchaseOrderStatus)
  status!: PurchaseOrderStatus;

  /** On the purchase order's own timeline (supplier and Propanet). */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /** Required to decline — Propanet needs to know what to route around. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/** The supplier's private working notes on a purchase order. */
export class UpdatePurchaseOrderFulfilmentDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  pickingNote?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  carrier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  trackingRef?: string;
}
