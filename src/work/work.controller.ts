import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { WorkStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { PlatformAuthGuard } from '../auth/guards/platform-auth.guard';
import {
  PlatformPermissionGuard,
  RequirePlatformPermission,
} from '../platform/platform-authz';
import { WorkService } from './work.service';
import { SweepsService } from './sweeps.service';

export class ListWorkQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;

  @IsOptional()
  @IsEnum(WorkStatus)
  status?: WorkStatus;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  kind?: string;
}

/**
 * Background work, for staff: what is queued, what failed and why, and a way to put
 * a failed job back. A job that exhausted its retries is the dead letter; it stays
 * here until someone looks at it.
 */
@Controller('platform/v1/work')
@UseGuards(PlatformAuthGuard, PlatformPermissionGuard)
export class WorkController {
  constructor(
    private readonly work: WorkService,
    private readonly sweeps: SweepsService,
  ) {}

  @Get()
  @RequirePlatformPermission('platform.work.manage')
  list(@Query() query: ListWorkQueryDto) {
    return this.work.list(query);
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePlatformPermission('platform.work.manage')
  retry(@Param('id') id: string) {
    return this.work.retry(id);
  }

  /**
   * Run due jobs and the sweeps now, rather than on the scheduler's next tick. What
   * the scheduler does anyway; exposed so an operator (and the e2e suite, which runs
   * without the timer) can drive it.
   */
  @Post('run')
  @HttpCode(HttpStatus.OK)
  @RequirePlatformPermission('platform.work.manage')
  async run() {
    const work = await this.work.runDue(100);
    const sweeps = await this.sweeps.runAll();
    return { work, sweeps };
  }
}
