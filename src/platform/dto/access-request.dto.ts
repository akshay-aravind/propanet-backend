import { AccessInterest, AccessRequestStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEmail,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/**
 * The public contact form. This is the ONLY unauthenticated write in the system, so
 * every field is length-capped and the route is throttled hard — it is a mailbox
 * anyone on the internet can post into.
 */
export class SubmitAccessRequestDto {
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  companyName!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  contactName!: string;

  @IsEmail()
  @MaxLength(200)
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  country?: string;

  @IsOptional()
  @IsEnum(AccessInterest)
  interest?: AccessInterest;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  message?: string;
}

export class ListAccessRequestsQueryDto {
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
  @IsEnum(AccessRequestStatus)
  status?: AccessRequestStatus;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  search?: string;
}

/** Staff triage. APPROVED is set by the onboarding flow itself, not by hand. */
export class UpdateAccessRequestDto {
  @IsOptional()
  @IsEnum(AccessRequestStatus)
  status?: AccessRequestStatus;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  staffNotes?: string;
}
