import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * What can go wrong with a delivered order, as the buyer names it. A fixed list so
 * staff can count each kind per supplier; anything else goes in the comment.
 */
export const ORDER_REVIEW_ISSUES = [
  'LATE',
  'DAMAGED',
  'WRONG_ITEMS',
  'MISSING_ITEMS',
  'QUALITY',
  'PACKAGING',
] as const;
export type OrderReviewIssue = (typeof ORDER_REVIEW_ISSUES)[number];

export class ReviewOrderDto {
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(ORDER_REVIEW_ISSUES.length)
  @IsIn(ORDER_REVIEW_ISSUES, { each: true })
  issues?: OrderReviewIssue[];

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  comment?: string;
}
