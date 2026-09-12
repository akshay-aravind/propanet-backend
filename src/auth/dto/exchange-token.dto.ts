import { IsString } from 'class-validator';

/**
 * Exchange an identity token for a tenant-scoped access token by naming the business
 * to act as. The user must hold an ACTIVE membership in it (checked server-side).
 */
export class ExchangeTokenDto {
  @IsString()
  businessId!: string;
}
