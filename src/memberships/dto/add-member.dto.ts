import { IsEmail, IsOptional, IsString } from 'class-validator';

export class AddMemberDto {
  // The person to add. They must already have a Propanet account (identity is global).
  @IsEmail()
  email!: string;

  // Optional role to grant immediately (e.g. "Procurement Manager"). System template
  // or a role authored by this business.
  @IsOptional()
  @IsString()
  roleName?: string;
}
