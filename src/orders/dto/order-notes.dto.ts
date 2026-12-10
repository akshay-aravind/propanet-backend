import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * A buyer's private annotation. Lives in its own single-tenant side table — nobody
 * but the buyer reads a buyer's internal cost centre.
 */
export class CreateBuyerNoteDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  note!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  costCenter?: string;
}
