import { Injectable } from '@nestjs/common';
import { ActorType, Prisma } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { PlatformDbService } from '../tenant/platform-db.service';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import { MAX_ID_LENGTH } from '../common/limits';

export class ListAuditQueryDto {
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

  /** One tenant's events. */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  businessId?: string;

  /** One document's history: pass both. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  resource?: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  resourceId?: string;

  /** An action code, or a prefix of one ("order." for every order action). */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  action?: string;

  @IsOptional()
  @IsEnum(ActorType)
  actorType?: ActorType;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_ID_LENGTH)
  actorId?: string;
}

/**
 * The audit trail, for staff: who did what to which record, when, and on whose
 * behalf. Reads audit_log across every tenant (its platform policy), including the
 * platform events no tenant sees — routing, sourcing, pricing.
 *
 * Every filter an operator uses is index-backed: a tenant's events by
 * (business_id, createdAt), one document's history by (resource_id, createdAt).
 */
@Injectable()
export class AuditFeedService {
  constructor(private readonly platformDb: PlatformDbService) {}

  async list(query: ListAuditQueryDto) {
    const { page, limit, skip } = pageWindow(query, { default: 50, max: 100 });
    const where: Prisma.AuditLogWhereInput = {
      ...(query.businessId ? { businessId: query.businessId } : {}),
      ...(query.resource ? { resource: query.resource } : {}),
      ...(query.resourceId ? { resourceId: query.resourceId } : {}),
      ...(query.action ? { action: { startsWith: query.action } } : {}),
      ...(query.actorType ? { actorType: query.actorType } : {}),
      ...(query.actorId ? { actorId: query.actorId } : {}),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, rows] = await Promise.all([
        tx.auditLog.count({ where, take: COUNT_CAP }),
        tx.auditLog.findMany({
          where,
          skip,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
      ]);
      return pageResult(rows, { total, page, limit });
    });
  }
}
