import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

/** Staff sign-in. There is no matching register DTO: staff are provisioned. */
export class PlatformLoginDto {
  @IsEmail()
  @MaxLength(200)
  email!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(200)
  password!: string;
}
