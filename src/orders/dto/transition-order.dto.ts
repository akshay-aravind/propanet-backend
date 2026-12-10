import { OrderStatus } from '@prisma/client';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Request a lifecycle move. Whether it is allowed is decided by order-lifecycle.ts
 * against the order's current status and the caller's party — this DTO only carries
 * the intent.
 */
export class TransitionOrderDto {
  @IsEnum(OrderStatus)
  status!: OrderStatus;

  /** Appended to the buyer's order timeline. A supplier never reads it. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /** Required when cancelling — enforced in the service, where the status is known. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
