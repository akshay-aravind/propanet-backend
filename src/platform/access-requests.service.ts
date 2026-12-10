import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { AccessRequestStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformDbService } from '../tenant/platform-db.service';
import { PlatformContextService } from '../tenant/platform-context.service';
import { AuditService } from '../common/audit/audit.service';
import { COUNT_CAP, pageResult, pageWindow } from '../common/pagination';
import {
  ListAccessRequestsQueryDto,
  SubmitAccessRequestDto,
  UpdateAccessRequestDto,
} from './dto/access-request.dto';

const PAGE_SIZES = { default: 25, max: 100 };

const REQUEST_FIELDS = {
  id: true,
  companyName: true,
  contactName: true,
  email: true,
  phone: true,
  country: true,
  interest: true,
  message: true,
  status: true,
  staffNotes: true,
  handledBy: true,
  handledAt: true,
  onboardedBusinessId: true,
  createdAt: true,
} satisfies Prisma.AccessRequestSelect;

/**
 * The front door of a closed marketplace.
 *
 * A company that wants to trade on Propanet cannot sign itself up; it fills in the
 * contact form, which lands here, and a staff member decides. So this file owns both
 * halves of that: one unauthenticated write, and the staff queue that answers it.
 *
 * The public submit is the only unauthenticated write in the system. It goes through
 * the raw Prisma client because the request arrives with no plane at all — no tenant,
 * no user, no staff member — which is exactly what the table's `public_submit` policy
 * is written for. The matching `platform_manage` policy is what stops the same table
 * being read back from anywhere but the staff plane.
 */
@Injectable()
export class AccessRequestsService {
  private readonly logger = new Logger(AccessRequestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly platformDb: PlatformDbService,
    private readonly context: PlatformContextService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Record a request from the public contact form.
   *
   * Returns nothing about the request but an acknowledgement: the response must not
   * become a way to probe whether a company is already a customer, and there is
   * nothing for an anonymous caller to do with an id it cannot read back.
   */
  async submit(dto: SubmitAccessRequestDto) {
    // createMany, not create: `create` issues INSERT … RETURNING, and Postgres checks
    // returned rows against the table's SELECT policies — which an anonymous caller
    // deliberately has none of. The insert alone is all the public_submit policy
    // allows, and all this endpoint needs.
    await this.prisma.accessRequest.createMany({
      data: [
        {
          companyName: dto.companyName.trim(),
          contactName: dto.contactName.trim(),
          email: dto.email.trim().toLowerCase(),
          phone: dto.phone?.trim(),
          country: dto.country?.trim(),
          interest: dto.interest,
          message: dto.message?.trim(),
        },
      ],
    });

    this.logger.log('Access request received from the contact form');

    return {
      message:
        'Thanks — your request is with our team. We will be in touch by email.',
    };
  }

  /** The staff triage queue, newest first. */
  async list(query: ListAccessRequestsQueryDto) {
    const { page, limit, skip } = pageWindow(query, PAGE_SIZES);

    const where: Prisma.AccessRequestWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { companyName: { contains: query.search, mode: 'insensitive' } },
              { contactName: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    return this.platformDb.withPlatform(async (tx) => {
      const [total, data] = await Promise.all([
        tx.accessRequest.count({ where, take: COUNT_CAP }),
        tx.accessRequest.findMany({
          where,
          skip,
          take: limit,
          // id breaks ties, as on every other list, so a page boundary between two
          // requests submitted in the same millisecond cannot repeat or drop one.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: REQUEST_FIELDS,
        }),
      ]);

      return pageResult(data, { total, page, limit });
    });
  }

  /** How many are still waiting — the badge on the admin nav. */
  async countNew(): Promise<number> {
    return this.platformDb.withPlatform((tx) =>
      tx.accessRequest.count({ where: { status: AccessRequestStatus.NEW } }),
    );
  }

  /**
   * Move a request through triage. APPROVED is normally set by onboarding itself
   * (see PlatformProvisioningService), so what staff do here is mark one contacted,
   * reject it, or leave a note for whoever picks it up next.
   */
  async update(id: string, dto: UpdateAccessRequestDto) {
    const { employeeId } = this.context.getRequired();

    return this.platformDb.withPlatform(async (tx) => {
      const before = await tx.accessRequest.findUnique({
        where: { id },
        select: { id: true, status: true },
      });
      if (!before) throw new NotFoundException('Access request not found');

      const request = await tx.accessRequest.update({
        where: { id },
        data: {
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          ...(dto.staffNotes !== undefined
            ? { staffNotes: dto.staffNotes }
            : {}),
          ...(dto.status !== undefined
            ? { handledBy: employeeId, handledAt: new Date() }
            : {}),
        },
        select: REQUEST_FIELDS,
      });

      await this.audit.record(tx, {
        actorType: 'employee',
        actorId: employeeId,
        // No tenant exists yet — that is the entire point of an access request.
        businessId: null,
        action: 'access_request.update',
        resource: 'access_request',
        resourceId: id,
        before: { status: before.status },
        after: { status: request.status },
      });

      return request;
    });
  }
}
