import { IsInt, IsString, Max, Min, MinLength } from 'class-validator';

export class AddToListDto {
  @IsString()
  @MinLength(1)
  productId!: string;
}

/**
 * Setting a basket quantity. Zero is valid and means "remove this line", which keeps
 * add/change/remove as one idempotent call the client can retry safely.
 */
export class SetCartItemDto {
  @IsInt()
  @Min(0)
  @Max(10_000)
  quantity!: number;
}
