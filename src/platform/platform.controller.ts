import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { PlatformAuthService } from './platform-auth.service';
import { PlatformOversightService } from './platform-oversight.service';
import { PlatformMetricsService } from './platform-metrics.service';
import { SupportAccessService } from './support-access.service';
import { PlatformProvisioningService } from './platform-provisioning.service';
import { PlatformEmployeesService } from './platform-employees.service';
import { AccessRequestsService } from './access-requests.service';
import { AuditFeedService, ListAuditQueryDto } from './audit-feed.service';
import { BusinessActivityService } from './business-activity.service';
import { PlatformAuthGuard } from '../auth/guards/platform-auth.guard';
import {
  AnyStaff,
  PlatformPermissionGuard,
  RequirePlatformPermission,
} from './platform-authz';
import {
  ActAsProductDto,
  CreateEmployeeDto,
  CreateSupportGrantDto,
  ListAccessRequestsQueryDto,
  ListBusinessesQueryDto,
  ListPlatformOrdersQueryDto,
  ListPlatformProductsQueryDto,
  PlatformLoginDto,
  ProvisionBusinessDto,
  ProvisionUserDto,
  SubmitAccessRequestDto,
  UpdateAccessRequestDto,
  UpdateBusinessStandingDto,
  UpdateCatalogCategoriesDto,
  UpdateEmployeeDto,
  UpdateProvisionedUserDto,
} from './dto';

/**
 * Staff sign-in. Sits outside the guarded controller below because it is what
 * produces the token that controller requires. Rate-limited harder than the tenant
 * login: there are few staff accounts and each one can see every tenant, so a
 * password-spraying attempt here matters more.
 */
@Controller('platform/v1/auth')
export class PlatformAuthController {
  constructor(private readonly auth: PlatformAuthService) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 300_000 } })
  login(@Body() dto: PlatformLoginDto) {
    return this.auth.login(dto);
  }

  // Any signed-in staff member may read their own profile and permissions.
  @Get('me')
  @UseGuards(PlatformAuthGuard)
  @AnyStaff()
  me() {
    return this.auth.me();
  }
}

/**
 * The public contact form.
 *
 * Unauthenticated and outside every guard, because the whole point is that the
 * company filling it in is not a customer and has no account to sign in with. It is
 * also the only unauthenticated write in the system, so it is throttled hard: five
 * submissions per IP per hour is far more than a real company needs and far less than
 * a script wants.
 */
@Controller('access-requests')
export class AccessRequestsController {
  constructor(private readonly accessRequests: AccessRequestsService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  submit(@Body() dto: SubmitAccessRequestDto) {
    return this.accessRequests.submit(dto);
  }
}

/**
 * The Propanet admin API.
 *
 * Everything here requires a `propanet-platform` token AND a platform permission —
 * staff are not uniformly all-powerful. Support can open grants but cannot bill;
 * Finance can bill but cannot suspend a business.
 *
 * Note what is NOT here: any endpoint that edits a tenant's own records directly.
 * Those live under /support/act-as, behind an active write grant, so they are
 * time-boxed and land in the customer's audit feed.
 */
@Controller('platform/v1')
@UseGuards(PlatformAuthGuard, PlatformPermissionGuard)
export class PlatformController {
  constructor(
    private readonly oversight: PlatformOversightService,
    private readonly metrics: PlatformMetricsService,
    private readonly support: SupportAccessService,
    private readonly provisioning: PlatformProvisioningService,
    private readonly employees: PlatformEmployeesService,
    private readonly accessRequests: AccessRequestsService,
    private readonly auditFeed: AuditFeedService,
    private readonly activity: BusinessActivityService,
  ) {}

  // ── Dashboard ──────────────────────────────────────────────────────────────

  @Get('metrics')
  @RequirePlatformPermission('platform.metrics.read')
  overview() {
    return this.metrics.overview();
  }

  // ── Businesses ─────────────────────────────────────────────────────────────

  @Get('businesses')
  @RequirePlatformPermission('platform.business.read')
  listBusinesses(@Query() query: ListBusinessesQueryDto) {
    return this.oversight.listBusinesses(query);
  }

  /**
   * Onboard a customer: the business, its first user, and that user's Owner role, in
   * one transaction. This is the ONLY way a business comes into existence — there is
   * no self-serve signup on the tenant plane.
   *
   * The response carries a generated password exactly once. Nothing reads it back.
   */
  @Post('businesses')
  @RequirePlatformPermission('platform.business.create')
  provisionBusiness(@Body() dto: ProvisionBusinessDto) {
    return this.provisioning.provisionBusiness(dto);
  }

  @Get('businesses/:id')
  @RequirePlatformPermission('platform.business.read')
  getBusiness(@Param('id') id: string) {
    return this.oversight.getBusiness(id);
  }

  /**
   * What a business has been doing as a buyer: orders and spend by day, open
   * orders, invoices, its basket and saved list, and the reviews it wrote.
   */
  @Get('businesses/:id/buying')
  @RequirePlatformPermission('platform.business.read')
  buyingActivity(@Param('id') id: string) {
    return this.activity.buying(id);
  }

  /**
   * What a business has been doing as a seller: purchase orders and sales by day,
   * what Propanet owes it, declined / late / unconfirmed purchase orders, and the
   * buyers' reviews of the orders it delivered.
   */
  @Get('businesses/:id/selling')
  @RequirePlatformPermission('platform.business.read')
  sellingActivity(@Param('id') id: string) {
    return this.activity.selling(id);
  }

  /** Suspend, reinstate, or change what a business is allowed to do. */
  @Patch('businesses/:id/standing')
  @RequirePlatformPermission('platform.business.manage')
  updateStanding(
    @Param('id') id: string,
    @Body() dto: UpdateBusinessStandingDto,
  ) {
    return this.oversight.updateBusinessStanding(id, dto);
  }

  /**
   * Limit a buying business to some of the catalogue's categories, or (an empty
   * list) give it the whole catalogue again.
   */
  @Put('businesses/:id/catalog-categories')
  @RequirePlatformPermission('platform.business.manage')
  updateCatalogCategories(
    @Param('id') id: string,
    @Body() dto: UpdateCatalogCategoriesDto,
  ) {
    return this.oversight.updateCatalogCategories(id, dto);
  }

  // ── A business's users ─────────────────────────────────────────────────────
  //
  // Propanet manages every customer login. A tenant can list its own team
  // (GET /api/v1/memberships) but cannot add to it or change a role — those routes
  // do not exist on the tenant plane, they exist here.

  @Get('businesses/:id/users')
  @RequirePlatformPermission('platform.user.manage')
  listBusinessUsers(@Param('id') id: string) {
    return this.provisioning.listUsers(id);
  }

  /**
   * The roles assignable inside this business: system templates plus anything the
   * business has authored. Served so the console's role picker follows the database
   * rather than a hardcoded list.
   */
  @Get('businesses/:id/roles')
  @RequirePlatformPermission('platform.user.manage')
  listBusinessRoles(@Param('id') id: string) {
    return this.provisioning.listAssignableRoles(id);
  }

  @Post('businesses/:id/users')
  @RequirePlatformPermission('platform.user.manage')
  addBusinessUser(@Param('id') id: string, @Body() dto: ProvisionUserDto) {
    return this.provisioning.addUser(id, dto);
  }

  /** Rename, suspend, re-role or reset the password of one member. */
  @Patch('users/:membershipId')
  @RequirePlatformPermission('platform.user.manage')
  updateBusinessUser(
    @Param('membershipId') membershipId: string,
    @Body() dto: UpdateProvisionedUserDto,
  ) {
    return this.provisioning.updateUser(membershipId, dto);
  }

  // ── Access requests ────────────────────────────────────────────────────────
  //
  // Triaging the contact form is the first step of onboarding a business, so it sits
  // behind the same permission as creating one.

  @Get('access-requests')
  @RequirePlatformPermission('platform.business.create')
  listAccessRequests(@Query() query: ListAccessRequestsQueryDto) {
    return this.accessRequests.list(query);
  }

  @Patch('access-requests/:id')
  @RequirePlatformPermission('platform.business.create')
  updateAccessRequest(
    @Param('id') id: string,
    @Body() dto: UpdateAccessRequestDto,
  ) {
    return this.accessRequests.update(id, dto);
  }

  // ── Propanet staff accounts ────────────────────────────────────────────────
  //
  // The accounts that can see every tenant. Platform Admin only — and the first one
  // is still made out of band with `yarn staff:create`.

  @Get('employees')
  @RequirePlatformPermission('platform.employee.manage')
  listEmployees() {
    return this.employees.list();
  }

  @Get('employees/roles')
  @RequirePlatformPermission('platform.employee.manage')
  listEmployeeRoles() {
    return this.employees.listRoles();
  }

  @Post('employees')
  @RequirePlatformPermission('platform.employee.manage')
  createEmployee(@Body() dto: CreateEmployeeDto) {
    return this.employees.create(dto);
  }

  @Patch('employees/:id')
  @RequirePlatformPermission('platform.employee.manage')
  updateEmployee(@Param('id') id: string, @Body() dto: UpdateEmployeeDto) {
    return this.employees.update(id, dto);
  }

  // ── Catalogue ──────────────────────────────────────────────────────────────

  /** Every supplier offer, with its supplier named and its sourcing (?sourced=false: the queue). */
  @Get('products')
  @RequirePlatformPermission('platform.product.read')
  listProducts(@Query() query: ListPlatformProductsQueryDto) {
    return this.oversight.listProducts(query);
  }

  // ── Orders ─────────────────────────────────────────────────────────────────
  // The list lives here; one order, routing and fulfilment are the fulfilment
  // desk's (PlatformFulfilmentController), billing is PlatformInvoicesController's.

  @Get('orders')
  @RequirePlatformPermission('platform.order.read')
  listOrders(@Query() query: ListPlatformOrdersQueryDto) {
    return this.oversight.listOrders(query);
  }

  // ── Audit ──────────────────────────────────────────────────────────────────

  /** Who did what to which record, across every tenant, platform events included. */
  @Get('audit')
  @RequirePlatformPermission('platform.audit.read')
  audit(@Query() query: ListAuditQueryDto) {
    return this.auditFeed.list(query);
  }

  // ── Support access ─────────────────────────────────────────────────────────

  @Post('support/grants')
  @RequirePlatformPermission('platform.support.grant')
  createGrant(@Body() dto: CreateSupportGrantDto) {
    return this.support.create(dto);
  }

  /** Write grants waiting for a second staff member. */
  @Get('support/grants/pending')
  @RequirePlatformPermission('platform.support.approve')
  pendingGrants() {
    return this.support.listPendingApprovals();
  }

  /** The second pair of eyes: approve another staff member's write grant. */
  @Post('support/grants/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePlatformPermission('platform.support.approve')
  approveGrant(@Param('id') id: string) {
    return this.support.approve(id);
  }

  @Get('support/grants/:businessId')
  @RequirePlatformPermission('platform.support.grant')
  listGrants(@Param('businessId') businessId: string) {
    return this.support.listForBusiness(businessId);
  }

  @Delete('support/grants/:id')
  @RequirePlatformPermission('platform.support.grant')
  revokeGrant(@Param('id') id: string) {
    return this.support.revoke(id);
  }

  /**
   * Act on a supplier's behalf. Requires an active write grant for that business,
   * approved by a second staff member — checked inside the service on every call.
   */
  @Post('support/act-as/products')
  @RequirePlatformPermission('platform.support.grant')
  actAsProduct(@Body() dto: ActAsProductDto) {
    return this.support.upsertProductAsSupplier(dto);
  }
}
