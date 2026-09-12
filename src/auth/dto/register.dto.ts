import { IsEmail, IsString, MinLength } from 'class-validator';

export class RegisterDto {
  @IsEmail()
  email!: string;

  // Minimum length only; do not cap low. Real strength policy is a later concern.
  @IsString()
  @MinLength(8)
  password!: string;
}
