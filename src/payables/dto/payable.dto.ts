import { PayableStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { MAX_ID_LENGTH } from '../../common/limits';

export class ListPayablesQueryDto {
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
  @IsEnum(PayableStatus)
  status?: PayableStatus;
}

export class ListPlatformPayablesQueryDto extends ListPayablesQueryDto {
  /** One supplier's payables. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  businessId?: string;

  /** Matched against the payable reference or the supplier's invoice number. */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;
}

/**
 * What staff record against a payable when the supplier's own paperwork arrives. The
 * accounting treatment and payment terms are business decisions not made yet, so this
 * records facts (their invoice number, the agreed due date) and computes nothing.
 */
export class UpdatePayableDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  supplierInvoiceRef?: string;

  @IsOptional()
  @IsDateString()
  dueDate?: string;
}

export class VoidPayableDto {
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason!: string;
}
