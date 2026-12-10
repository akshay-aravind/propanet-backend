import { BusinessStatus } from '@prisma/client';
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

export class ListBusinessesQueryDto {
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
  @IsEnum(BusinessStatus)
  status?: BusinessStatus;

  /** Filter by what the business is allowed to do, not by an entity "type". */
  @IsOptional()
  @IsIn(['buyer', 'seller'])
  capability?: 'buyer' | 'seller';

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;
}
