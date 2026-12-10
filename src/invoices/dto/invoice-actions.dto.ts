import { InvoiceStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { MAX_ID_LENGTH, MAX_MONEY, MONEY_DECIMALS } from '../../common/limits';

export class IssueInvoiceDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ID_LENGTH)
  orderId!: string;

  /** Defaults to 30-day terms when omitted. */
  @IsOptional()
  @IsDateString()
  dueDate?: string;
}

/**
 * A payment received or made. The reference IS the payment's identity: the bank
 * transfer reference, cheque number or card-settlement id. Recording the same
 * reference twice — a retried request, a double click, two staff at once — applies
 * the payment once and returns the original.
 */
export class RecordPaymentDto {
  // To the fils: a sub-cent payment would round to nothing and be recorded as a
  // payment that changed no balance.
  @IsNumber(MONEY_DECIMALS)
  @Min(0.01)
  @Max(MAX_MONEY)
  amount!: number;

  // Trimmed and bounded; letters, digits and common separators only, so a reference
  // is something a person can read off a bank statement and search for.
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9 ._:/#-]*$/, {
    message:
      'reference may contain letters, digits, spaces and . _ : / # - only',
  })
  reference!: string;

  /** When the money arrived (or left). Defaults to now. */
  @IsOptional()
  @IsDateString()
  paidAt?: string;
}

export class VoidInvoiceDto {
  // Required, not optional: a voided billing document must say why on its face.
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason!: string;
}

export class ListPlatformInvoicesQueryDto {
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
  @IsEnum(InvoiceStatus)
  status?: InvoiceStatus;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  buyerBusinessId?: string;

  /** Matched against the invoice number. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  search?: string;
}
