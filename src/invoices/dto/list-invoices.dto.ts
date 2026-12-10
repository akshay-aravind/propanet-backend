import { InvoiceStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, Min } from 'class-validator';

export class ListInvoicesQueryDto {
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

  /**
   * Accepted for older clients and ignored: invoices are Propanet's to the buyer. A
   * seller's side of billing is its payables (/api/v1/payables).
   */
  @IsOptional()
  @IsIn(['buyer'])
  role?: 'buyer';
}
