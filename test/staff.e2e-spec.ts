/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call */
/**
 * Propanet's own staff: what each role may do, the second pair of eyes on write
 * access into a customer's account, the background-work dead letter, and the audit
 * trail — including what a customer's own audit rows must never contain.
 */
import {
  Harness,
  Provisioned,
  addUser,
  asSystemDb,
  asTenantDb,
  bearer,
  bootHarness,
  catalogProduct,
  checkoutOne,
  eventually,
  numbersIn,
  offer,
  provision,
  purchaseOrderFor,
  route,
  runWork,
  signIn,
  staff,
  text,
  uniq,
} from './harness';

describe('Staff plane: roles, grants, work, audit (e2e)', () => {
  let h: Harness;
  let seller: Provisioned;
  let sellerToken: string;
  let buyer: Provisioned;
  let buyerToken: string;

  beforeAll(async () => {
    h = await bootHarness();
    seller = await provision(h, { canBuy: false, canSell: true });
    sellerToken = (await signIn(h, seller)).accessToken;
    buyer = await provision(h, { canBuy: true, canSell: false });
    buyerToken = (await signIn(h, buyer)).accessToken;
  });

  afterAll(async () => {
    await h.prisma.employee.deleteMany({
      where: { email: { startsWith: 'e2e-staff-' } },
    });
    await h.close();
  });

  /** A second staff account in a given role, signed in. */
  async function colleague(roleName: string) {
    const email = `e2e-staff-${uniq()}@propanet.ae`;
    const created = await h.http
      .post('/platform/v1/employees')
      .set(staff(h))
      .send({ email, roleName })
      .expect(201);
    const login = await h.http
      .post('/platform/v1/auth/login')
      .send({ email, password: created.body.temporaryPassword })
      .expect(200);
    return {
      id: created.body.id as string,
      token: login.body.accessToken as string,
    };
  }

  describe('support access', () => {
    it('needs a second staff member before write access into an account works', async () => {
      const product = {
        body: await offer(h, sellerToken, {
          name: 'Widget',
          sku: `W-${uniq()}`,
          category: 'tools',
          price: 5,
          stock: 5,
        }),
      };

      const grant = await h.http
        .post('/platform/v1/support/grants')
        .set(staff(h))
        .send({
          businessId: seller.businessId,
          reason: 'Supplier asked us to correct stock',
          ticketRef: `T-${uniq()}`,
          readOnly: false,
          durationHours: 2,
        })
        .expect(201);
      expect(grant.body.state).toBe('PENDING_APPROVAL');

      const actAs = () =>
        h.http.post('/platform/v1/support/act-as/products').set(staff(h)).send({
          businessId: seller.businessId,
          productId: product.body.id,
          stock: 7,
        });
      await actAs().expect(403);

      // Nobody approves their own request — not through the API…
      await h.http
        .post(`/platform/v1/support/grants/${grant.body.id}/approve`)
        .set(staff(h))
        .expect(403);
      // …and not through the database either.
      await expect(
        asSystemDb(h, (tx) =>
          tx.supportAccessGrant.updateMany({
            where: { id: grant.body.id },
            data: { approvedBy: grant.body.employeeId, approvedAt: new Date() },
          }),
        ),
      ).rejects.toThrow();

      const approver = await colleague('Platform Admin');
      const pending = await h.http
        .get('/platform/v1/support/grants/pending')
        .set(bearer(approver.token))
        .expect(200);
      expect(pending.body.map((g: { id: string }) => g.id)).toContain(
        grant.body.id,
      );
      const approved = await h.http
        .post(`/platform/v1/support/grants/${grant.body.id}/approve`)
        .set(bearer(approver.token))
        .expect(200);
      expect(approved.body).toMatchObject({
        state: 'ACTIVE',
        approvedBy: approver.id,
      });
      await h.http
        .post(`/platform/v1/support/grants/${grant.body.id}/approve`)
        .set(bearer(approver.token))
        .expect(409);

      await actAs().expect(201);
      const stock = await h.http
        .get(`/api/v1/products/${product.body.id}`)
        .set(bearer(sellerToken))
        .expect(200);
      expect(stock.body.stock).toBe(7);

      // The customer sees the access Propanet opened, and who approved it is recorded.
      const feed = await h.http
        .get('/api/v1/support-grants')
        .set(bearer(sellerToken))
        .expect(200);
      expect(feed.body[0]).toMatchObject({
        id: grant.body.id,
        readOnly: false,
        state: 'ACTIVE',
        approvedAt: expect.any(String),
      });
      expect(feed.body[0]).not.toHaveProperty('approvedBy');

      // Someone without the team permission cannot read it.
      const member = await addUser(h, seller.businessId, 'Warehouse');
      const memberToken = (await signIn(h, member)).accessToken;
      await h.http
        .get('/api/v1/support-grants')
        .set(bearer(memberToken))
        .expect(403);
    });

    it('opens read-only access at once, and never lets it write', async () => {
      const grant = await h.http
        .post('/platform/v1/support/grants')
        .set(staff(h))
        .send({
          businessId: seller.businessId,
          reason: 'Looking into an order question',
          ticketRef: `T-${uniq()}`,
        })
        .expect(201);
      expect(grant.body).toMatchObject({ readOnly: true, state: 'ACTIVE' });
      await h.http
        .post(`/platform/v1/support/grants/${grant.body.id}/approve`)
        .set(bearer((await colleague('Platform Admin')).token))
        .expect(400);
    });
  });

  describe('staff roles', () => {
    it('keeps each staff role to its own desk', async () => {
      const support = await colleague('Support');
      const finance = await colleague('Platform Finance');
      const product = await catalogProduct(h, sellerToken);
      const order = await checkoutOne(h, buyerToken, product.id, 1);

      // Support reads orders, and cannot bill, price or route.
      await h.http
        .get('/platform/v1/orders')
        .set(bearer(support.token))
        .expect(200);
      await h.http
        .post('/platform/v1/invoices')
        .set(bearer(support.token))
        .send({ orderId: order.id })
        .expect(403);
      await h.http
        .put(`/platform/v1/catalog/${product.id}/pricing`)
        .set(bearer(support.token))
        .send({ method: 'MANUAL', value: 1 })
        .expect(403);
      // Support reads orders but never sources or routes them.
      await h.http
        .post(`/platform/v1/orders/${order.id}/sourcing/plan`)
        .set(bearer(support.token))
        .send({})
        .expect(403);
      await h.http
        .post(`/platform/v1/orders/${order.id}/route`)
        .set(bearer(support.token))
        .send({})
        .expect(403);
      await h.http
        .post('/platform/v1/support/grants/x/approve')
        .set(bearer(support.token))
        .expect(403);

      // Finance bills and pays suppliers, and cannot route or reprice.
      await h.http
        .post(`/platform/v1/orders/${order.id}/route`)
        .set(bearer(finance.token))
        .send({})
        .expect(403);
      await h.http
        .post('/platform/v1/invoices')
        .set(bearer(finance.token))
        .send({ orderId: order.id })
        .expect(201);
      await h.http
        .get('/platform/v1/payables')
        .set(bearer(finance.token))
        .expect(200);
      await h.http
        .get('/platform/v1/audit')
        .set(bearer(finance.token))
        .expect(200);
      await h.http
        .get('/platform/v1/work')
        .set(bearer(finance.token))
        .expect(403);
    });

    it('keeps customer tokens off every staff desk', async () => {
      for (const path of [
        '/platform/v1/catalog',
        '/platform/v1/product-requests',
        '/platform/v1/purchase-orders',
        '/platform/v1/invoices',
        '/platform/v1/payables',
        '/platform/v1/audit',
        '/platform/v1/work',
      ]) {
        await h.http.get(path).set(bearer(buyerToken)).expect(401);
      }
    });
  });

  describe('background work', () => {
    it('parks a job that keeps failing for staff, and puts it back on request', async () => {
      const kind = `e2e.unknown.${uniq()}`;
      await asSystemDb(h, (tx) =>
        tx.pendingWork.createMany({
          data: [{ kind, payload: {}, enqueuedBy: 'e2e', maxAttempts: 1 }],
        }),
      );
      await runWork(h);

      // Another suite's run may have claimed the job first; wait for its outcome.
      const failed = await eventually(async () => {
        const res = await h.http
          .get('/platform/v1/work')
          .query({ status: 'FAILED', kind })
          .set(staff(h))
          .expect(200);
        expect(res.body.data).toHaveLength(1);
        return res;
      });
      expect(failed.body.data[0]).toMatchObject({
        kind,
        status: 'FAILED',
        attempts: 1,
        lastError: expect.stringMatching(/No handler/),
      });

      const retried = await h.http
        .post(`/platform/v1/work/${failed.body.data[0].id}/retry`)
        .set(staff(h))
        .expect(200);
      expect(retried.body).toMatchObject({ status: 'PENDING', attempts: 0 });
      await h.http
        .post(`/platform/v1/work/${failed.body.data[0].id}/retry`)
        .set(staff(h))
        .expect(404);
    });
  });

  describe('the audit trail', () => {
    it('records the whole sale for staff, and nothing of the other side in either customer’s rows', async () => {
      const product = await catalogProduct(h, sellerToken, {
        cost: 61.3,
        price: 88.7,
      });
      const order = await checkoutOne(h, buyerToken, product.id, 1);
      await route(h, order.id, seller.businessId);
      const po = await purchaseOrderFor(h, sellerToken, order.id);
      for (const status of [
        'CONFIRMED',
        'PACKED',
        'OUT_FOR_DELIVERY',
        'DELIVERED',
      ]) {
        await h.http
          .patch(`/api/v1/purchase-orders/${po.id}/status`)
          .set(bearer(sellerToken))
          .send({ status })
          .expect(200);
      }
      const invoice = await h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id })
        .expect(201);
      await h.http
        .post(`/platform/v1/invoices/${invoice.body.id}/payments`)
        .set(staff(h))
        .send({ amount: invoice.body.total, reference: `FT-${uniq()}` })
        .expect(201);

      // Staff: the order's full history, routing included.
      const history = await h.http
        .get('/platform/v1/audit')
        .query({ resourceId: order.id })
        .set(staff(h))
        .expect(200);
      const actions = history.body.data.map(
        (e: { action: string }) => e.action,
      );
      for (const expected of [
        'order.create',
        'order.route',
        'order.assigned',
        'order.confirmed',
        'order.delivered',
      ]) {
        expect(actions).toContain(expected);
      }
      const routing = history.body.data.find(
        (e: { action: string }) => e.action === 'order.route',
      );
      expect(routing).toMatchObject({
        businessId: null,
        after: {
          purchaseOrders: [{ supplierBusinessId: seller.businessId }],
        },
      });
      // So is the sourcing plan the order was priced from.
      expect(actions).toContain('order.sourcing.plan');
      expect(
        history.body.data.find(
          (e: { action: string }) => e.action === 'order.sourcing.plan',
        ),
      ).toMatchObject({ businessId: null });

      // The buyer's own audit rows — what any tenant audit screen could ever show —
      // carry nothing of the supplier.
      const buyerRows = await asTenantDb(h, buyer.businessId, (tx) =>
        tx.auditLog.findMany({ where: { businessId: buyer.businessId } }),
      );
      expect(buyerRows.length).toBeGreaterThan(5);
      expect(text(buyerRows)).not.toContain(seller.businessId);
      expect(text(buyerRows)).not.toContain(po.id);
      expect(text(buyerRows)).not.toContain(product.offerId);
      expect(numbersIn(buyerRows)).not.toContain(61.3);

      // …and the supplier's carry nothing of the buyer or of Propanet's price.
      const sellerRows = await asTenantDb(h, seller.businessId, (tx) =>
        tx.auditLog.findMany({ where: { businessId: seller.businessId } }),
      );
      expect(text(sellerRows)).not.toContain(buyer.businessId);
      expect(text(sellerRows)).not.toContain(order.id);
      expect(numbersIn(sellerRows)).not.toContain(88.7);
      // Platform events are in nobody's feed.
      const platformEvents = await asTenantDb(h, buyer.businessId, (tx) =>
        tx.auditLog.count({ where: { businessId: null } }),
      );
      expect(platformEvents).toBe(0);
    });
  });
});
