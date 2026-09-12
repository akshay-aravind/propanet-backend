import { IsString } from 'class-validator';

export class AssignRoleDto {
  // Role to grant, by name — a system template or a role this business authored.
  @IsString()
  roleName!: string;
}
