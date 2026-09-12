import { IsString } from 'class-validator';

export class RefreshDto {
  // Opaque `<sessionId>.<secret>` string returned at login.
  @IsString()
  refreshToken!: string;
}
