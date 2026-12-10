/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
/**
 * Shared e2e harness: boots the real application (same pipeline as main.ts) and
 * drives it the way the SPA and the admin console do.
 *
 * REQUIRES a migrated, seeded database, reached as the unprivileged app role:
 *   yarn db:migrate:deploy && yarn db:seed
 * The suite writes only rows it creates, under random names, and removes the staff
 * account it bootstraps.
 */
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';

export const uniq = () => Math.random().toString(36).slice(2, 10);

export type Http = ReturnType<typeof request>;

export interface Harness {
  app: NestExpressApplication;
  http: Http;
  prisma: PrismaService;
  staffToken: string;
  close(): Promise<void>;
}

export async function bootHarness(): Promise<Harness> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>({
    logger: ['error'],
  });
  configureApp(app);
  await app.init();

  const http = request(app.getHttpServer());
  const prisma = app.get(PrismaService);

  // The first Platform Admin is made out of band, exactly as `yarn staff:create`
  // does — there is deliberately no endpoint for it.
  const staffEmail = `ops-${uniq()}@propanet.ae`;
  const role = await prisma.platformRole.findUnique({
    where: { name: 'Platform Admin' },
    select: { id: true },
  });
  if (!role)
    throw new Error('Platform Admin role missing — run `yarn db:seed`.');
  await prisma.employee.create({
    data: {
      email: staffEmail,
      password: await bcrypt.hash('staff-password-123', 10),
      roles: { create: { roleId: role.id } },
    },
  });

  const login = await http
    .post('/platform/v1/auth/login')
    .send({ email: staffEmail, password: 'staff-password-123' })
    .expect(200);

  return {
    app,
    http,
    prisma,
    staffToken: login.body.accessToken as string,
    close: async () => {
      await prisma.employee.deleteMany({ where: { email: staffEmail } });
      await app.close();
    },
  };
}

export interface Provisioned {
  businessId: string;
  membershipId: string;
  email: string;
  password: string;
}

/** Onboard a business and its Owner through the staff API. */
export async function provision(
  h: Harness,
  opts: {
    canBuy?: boolean;
    canSell?: boolean;
    name?: string;
    contactEmail?: string;
    contactPhone?: string;
  } = {},
): Promise<Provisioned> {
  const email = `owner-${uniq()}@ex.com`;
  const res = await h.http
    .post('/platform/v1/businesses')
    .set('Authorization', `Bearer ${h.staffToken}`)
    .send({
      name: opts.name ?? `Business ${uniq()}`,
      canBuy: opts.canBuy ?? true,
      canSell: opts.canSell ?? false,
      addressLine1: '1 Harbour Road',
      city: 'Dubai',
      country: 'AE',
      contactEmail: opts.contactEmail,
      contactPhone: opts.contactPhone,
      owner: { email },
    })
    .expect(201);

  return {
    businessId: res.body.business.id,
    membershipId: res.body.owner.membershipId,
    email,
    password: res.body.owner.temporaryPassword,
  };
}

/** Add a user with a given role to a business. */
export async function addUser(
  h: Harness,
  businessId: string,
  roleName: string,
): Promise<Provisioned> {
  const email = `user-${uniq()}@ex.com`;
  const res = await h.http
    .post(`/platform/v1/businesses/${businessId}/users`)
    .set('Authorization', `Bearer ${h.staffToken}`)
    .send({ email, roleName })
    .expect(201);
  return {
    businessId,
    membershipId: res.body.membershipId,
    email,
    password: res.body.temporaryPassword,
  };
}

export interface Session {
  accessToken: string;
  identityToken: string;
  refreshToken: string;
}

/**
 * Sign in exactly as the SPA does: login → list memberships → exchange for a tenant
 * token. Listing memberships is part of the path on purpose — it is the step that
 * reads the business under the user-only scope.
 */
export async function signIn(h: Harness, who: Provisioned): Promise<Session> {
  const login = await h.http
    .post('/auth/login')
    .send({ email: who.email, password: who.password })
    .expect(200);

  const memberships = await h.http
    .get('/auth/memberships')
    .set('Authorization', `Bearer ${login.body.identityToken}`)
    .expect(200);
  const mine = (memberships.body as { business: { id: string } }[]).find(
    (m) => m.business?.id === who.businessId,
  );
  if (!mine) throw new Error('membership listing did not include the business');

  const exchanged = await h.http
    .post('/auth/token')
    .set('Authorization', `Bearer ${login.body.identityToken}`)
    .send({ businessId: who.businessId })
    .expect(200);

  return {
    accessToken: exchanged.body.accessToken,
    identityToken: login.body.identityToken,
    refreshToken: login.body.refreshToken,
  };
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** The business a tenant access token acts for (its `bid` claim). */
export function businessOf(token: string): string {
  const payload = JSON.parse(
    Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
  ) as { bid: string };
  return payload.bid;
}

/**
 * Give a supplier an offer, as Propanet does when it approves a product request:
 * written on the platform plane (the `platform_assign` policy), owned by the
 * supplier from then on. Suppliers cannot create offers through the API any more —
 * the product-request flow itself is covered in product-requests.e2e-spec.ts.
 */
async function assignOffer(
  h: Harness,
  sellerToken: string,
  data: {
    name: string;
    sku: string;
    category: string;
    price: number;
    stock: number;
    [key: string]: unknown;
  },
): Promise<{ id: string; category: string; sku: string }> {
  const businessId = businessOf(sellerToken);
  const { validUntil, ...rest } = data;
  const offer = await h.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.platform_actor', 'harness', true)`;
    const business = await tx.business.findUniqueOrThrow({
      where: { id: businessId },
      select: { status: true, canSell: true },
    });
    const until = validUntil ? new Date(validUntil as string) : null;
    return tx.product.create({
      data: {
        unit: 'unit',
        ...(rest as object),
        businessId,
        validUntil: until,
        status: 'PUBLISHED',
        listed:
          business.canSell &&
          business.status === 'ACTIVE' &&
          (until === null || until.getTime() > Date.now()),
      } as never,
      select: { id: true, category: true, sku: true },
    });
  });
  return offer;
}

/** A supplier offer, offered to Propanet (legacy name: see `offer`). */
export async function listedProduct(
  h: Harness,
  sellerToken: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; category: string }> {
  const { id, category } = await offer(h, sellerToken, overrides);
  return { id, category };
}

export const staff = (h: Harness) => bearer(h.staffToken);

/**
 * A supplier's OFFER: a product Propanet has assigned it, offered to Propanet at
 * `price` (the supplier's cost). Buyers cannot see this — see `catalogProduct`.
 */
export async function offer(
  h: Harness,
  sellerToken: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; category: string; sku: string }> {
  return assignOffer(h, sellerToken, {
    name: `Supplier item ${uniq()}`,
    category: `cat-${uniq()}`,
    price: 10,
    stock: 100,
    ...overrides,
    sku: (overrides.sku as string) ?? `SKU-${uniq()}`,
  });
}

/**
 * A product in PROPANET's catalogue, supplied by a new offer from `sellerToken`:
 * the supplier offers it at `cost`, and staff list it at `price` (manual pricing).
 * Returns both identities — the buyer only ever sees `id` / `sku`.
 */
export async function catalogProduct(
  h: Harness,
  sellerToken: string,
  opts: {
    cost?: number;
    price?: number;
    stock?: number;
    category?: string;
    name?: string;
    offerOverrides?: Record<string, unknown>;
  } = {},
): Promise<{
  id: string;
  sku: string;
  category: string;
  offerId: string;
  offerSku: string;
}> {
  const category = opts.category ?? `cat-${uniq()}`;
  const supplied = await offer(h, sellerToken, {
    category,
    price: opts.cost ?? 10,
    stock: opts.stock ?? 100,
    ...(opts.offerOverrides ?? {}),
  });
  const created = await h.http
    .post('/platform/v1/catalog')
    .set(staff(h))
    .send({
      name: opts.name ?? `Propanet item ${uniq()}`,
      category,
      offerId: supplied.id,
      pricing: { method: 'MANUAL', value: opts.price ?? 14 },
      status: 'ACTIVE',
    })
    .expect(201);
  return {
    id: created.body.id,
    sku: created.body.sku,
    category,
    offerId: supplied.id,
    offerSku: supplied.sku,
  };
}

/** Put a catalogue product in the buyer's basket and check out. First order back. */
export async function checkoutOne(
  h: Harness,
  buyerToken: string,
  catalogProductId: string,
  quantity: number,
) {
  await h.http
    .put(`/api/v1/procurement/cart/items/${catalogProductId}`)
    .set(bearer(buyerToken))
    .send({ quantity })
    .expect(200);
  const res = await h.http
    .post('/api/v1/orders/checkout')
    .set(bearer(buyerToken))
    .send({})
    .expect(201);
  return res.body.orders[0];
}

/** The order as staff see it. */
export async function staffOrder(h: Harness, orderId: string) {
  const res = await h.http
    .get(`/platform/v1/orders/${orderId}`)
    .set(staff(h))
    .expect(200);
  return res.body;
}

/**
 * Prices are no longer verified before routing (orders are fixed-price and route at
 * checkout). Returns the order as staff see it, for call sites written before that.
 */
export async function verifyAll(
  h: Harness,
  orderId: string,
  _costs: Record<string, number> = {},
) {
  return staffOrder(h, orderId);
}

/**
 * Put a whole order with ONE supplier (staff): every line from that supplier's offer —
 * or, for a line it has no offer for, at the cost in `lineCosts`. Checkout has
 * usually routed the order already; a line already wholly on a live purchase order
 * to that supplier is left alone, any other is re-planned, which sends its purchase
 * order at once. Returns the order as staff see it.
 */
export async function route(
  h: Harness,
  orderId: string,
  supplierBusinessId: string,
  extra: {
    lineCosts?: { orderLineId: string; unitCost: number }[];
    note?: string;
  } = {},
) {
  const detail = await staffOrder(h, orderId);
  const agreed = new Map(
    (extra.lineCosts ?? []).map((c) => [c.orderLineId, c.unitCost]),
  );
  for (const line of detail.lines as {
    id: string;
    quantity: number;
    sourcing: {
      shares: {
        quantity: number;
        state: string;
        supplier: { id: string };
      }[];
      offers: { offerId: string; supplier: { id: string } | null }[];
    };
  }[]) {
    const placed = line.sourcing.shares.filter(
      (share) =>
        share.supplier.id === supplierBusinessId &&
        (share.state === 'issued' || share.state === 'locked'),
    );
    const already =
      !agreed.has(line.id) &&
      placed.reduce((sum, share) => sum + share.quantity, 0) ===
        line.quantity &&
      line.sourcing.shares.length === placed.length;
    if (already) continue;

    const offer = line.sourcing.offers.find(
      (o) => o.supplier?.id === supplierBusinessId,
    );
    const share =
      offer && !agreed.has(line.id)
        ? { offerId: offer.offerId, quantity: line.quantity }
        : {
            supplierBusinessId,
            quantity: line.quantity,
            unitCost: agreed.get(line.id),
          };
    await h.http
      .put(`/platform/v1/orders/${orderId}/lines/${line.id}/sourcing`)
      .set(staff(h))
      .send({ shares: [share] })
      .expect(200);
  }
  return staffOrder(h, orderId);
}

/** The active purchase order of an order, as the supplier sees its list. */
export async function purchaseOrderFor(
  h: Harness,
  sellerToken: string,
  orderId: string,
) {
  const detail = await h.http
    .get(`/platform/v1/orders/${orderId}`)
    .set(staff(h))
    .expect(200);
  const active = (
    detail.body.purchaseOrders as { id: string; status: string }[]
  ).find((po) => !['DECLINED', 'CANCELLED'].includes(po.status));
  if (!active) throw new Error('order has no active purchase order');
  const po = await h.http
    .get(`/api/v1/purchase-orders/${active.id}`)
    .set(bearer(sellerToken))
    .expect(200);
  return po.body;
}

/** Run the background-work queue and sweeps now (the scheduler is off in tests). */
export async function runWork(h: Harness) {
  const res = await h.http
    .post('/platform/v1/work/run')
    .set(staff(h))
    .expect(200);
  return res.body;
}

/**
 * Run raw queries as a TENANT would reach the database: the app role, with only
 * `app.business_id` set. What RLS admits here is what any code path in that tenant's
 * context could ever read — the structural half of the anonymity guarantee.
 */
export function asTenantDb<T>(
  h: Harness,
  businessId: string,
  fn: (
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
  ) => Promise<T>,
): Promise<T> {
  return h.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.business_id', ${businessId}, true)`;
    return fn(tx);
  });
}

/** Run raw queries as Propanet's `system` actor (to stage time-based states). */
export function asSystemDb<T>(
  h: Harness,
  fn: (
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
  ) => Promise<T>,
): Promise<T> {
  return h.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.platform_actor', 'system', true)`;
    return fn(tx);
  });
}

/** Everything a response said, as one string — for "must not contain" checks. */
export const text = (body: unknown) => JSON.stringify(body);

/**
 * Every number anywhere in a response. "Does the buyer's response contain the
 * supplier's cost?" is asked of the numbers, not the text: a cost of 7.5 would
 * otherwise "appear" inside a timestamp like 10:07:52.
 */
export function numbersIn(body: unknown): number[] {
  const found: number[] = [];
  const walk = (value: unknown) => {
    if (typeof value === 'number') found.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object')
      Object.values(value).forEach(walk);
  };
  walk(body);
  return found;
}

/**
 * Retry an assertion until it holds (or time runs out). For background work: any
 * API process — including another suite's — may be the one that runs a job or a
 * sweep, so a test waits for the outcome rather than asserting who produced it.
 */
export async function eventually<T>(
  check: () => Promise<T>,
  { timeoutMs = 10_000, intervalMs = 200 } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await check();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  throw lastError;
}
