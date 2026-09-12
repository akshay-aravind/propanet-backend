import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ExchangeTokenDto } from './dto/exchange-token.dto';
import { RefreshDto } from './dto/refresh.dto';
import { IdentityAuthGuard } from './guards/identity-auth.guard';
import { CurrentUser } from './decorators/current-user.decorator';
import type { IdentityPrincipal } from './auth-request';

/**
 * Identity-plane endpoints. These sit under /auth (not /api/v1) — they establish
 * "who", before any business is chosen. Login/register are rate-limited.
 */
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('register')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }

  @Get('memberships')
  @UseGuards(IdentityAuthGuard)
  listMemberships(@CurrentUser() user: IdentityPrincipal) {
    return this.authService.listMemberships(user.userId);
  }

  @Post('token')
  @HttpCode(HttpStatus.OK)
  @UseGuards(IdentityAuthGuard)
  exchangeToken(
    @CurrentUser() user: IdentityPrincipal,
    @Body() dto: ExchangeTokenDto,
  ) {
    return this.authService.exchangeToken(user.userId, dto.businessId);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  refresh(@Body() dto: RefreshDto) {
    return this.authService.refresh(dto.refreshToken);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  logout(@Body() dto: RefreshDto) {
    return this.authService.logout(dto.refreshToken);
  }
}
