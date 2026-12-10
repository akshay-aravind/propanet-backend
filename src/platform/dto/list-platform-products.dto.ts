import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { MAX_ID_LENGTH } from '../../common/limits';

const toBoolean = ({ value }: { value: unknown }) =>
  value === 'true' || value === true
    ? true
    : value === 'false' || value === false
      ? false
      : value;

export const OFFER_STATES = [
  'selling',
  'paused',
  'blocked',
  'unassigned',
  'archived',
] as const;
export type OfferState = (typeof OFFER_STATES)[number];

/** Supplier offers, as staff browse them. */
export class ListPlatformProductsQueryDto {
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
  @IsString()
  @MaxLength(120)
  search?: string;

  /** Narrow to one supplier's offers. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  businessId?: string;

  /** Only offers Propanet may source from now. */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  listedOnly?: boolean;

  /** true: supplying a catalogue product; false: not yet (the sourcing queue). */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  sourced?: boolean;

  /** The offers supplying one catalogue product. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  catalogProductId?: string;

  /** The catalogue category of the product it supplies (or its own, if unassigned). */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;

  /**
   * Where the offer stands, as staff read it:
   *   selling    — Propanet may source it now;
   *   paused     — assigned, but the supplier is not offering it;
   *   blocked    — Propanet blocked it;
   *   unassigned — supplies no catalogue product (awaiting a product request);
   *   archived   — the supplier no longer sells it.
   */
  @IsOptional()
  @IsIn(OFFER_STATES)
  state?: OfferState;
}
