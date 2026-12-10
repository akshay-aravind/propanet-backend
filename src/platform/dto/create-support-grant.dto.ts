import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/**
 * Open time-boxed access into one tenant. Every field here exists so the grant can
 * be explained later: which business, why, against which ticket, for how long, and
 * whether it was allowed to write.
 */
export class CreateSupportGrantDto {
  @IsString()
  @MinLength(1)
  businessId!: string;

  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(64)
  ticketRef!: string;

  /**
   * Read-only unless explicitly set false. Writing inside a customer's account is a
   * deliberate escalation, so it must be asked for rather than inherited.
   */
  @IsOptional()
  @IsBoolean()
  readOnly?: boolean;

  /** Clamped server-side to SUPPORT_GRANT_MAX_HOURS. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(24)
  durationHours?: number;
}
