/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call */
/**
 * Money in and money out. Propanet invoices the buyer and records what it receives;
 * it owes the supplier for what was delivered and records what it pays. Both
 * ledgers are idempotent on the payment reference — the retries, double clicks and
 * concurrent duplicates below each apply a payment exactly once.
 */
import {
  Harness,
  Provisioned,
  asSystemDb,
  bearer,
  bootHarness,
  catalogProduct,
  checkoutOne,
  eventually,
  provision,
  purchaseOrderFor,
  route,
  runWork,
  signIn,
  staff,
  uniq,
} from './harness';

describe('Billing: invoices, payments, payables (e2e)', () => {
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
    await h.close();
  });

  /** An order for AED 100.00 + 5% VAT = 105.00, routed to the seller. */
  async function routedOrder() {
    const product = await catalogProduct(h, sellerToken, {
      cost: 70,
      price: 100,
      stock: 100,
    });
    const order = await checkoutOne(h, buyerToken, product.id, 1);
    await route(h, order.id, seller.businessId);
    return { product, order };
  }

  const pay = (invoiceId: string, amount: number, reference: string) =>
    h.http
      .post(`/platform/v1/invoices/${invoiceId}/payments`)
      .set(staff(h))
      .send({ amount, reference });

  it('issues one invoice per order, even when two staff issue at once', async () => {
    const { order } = await routedOrder();
    const issued = await Promise.all([
      h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id }),
      h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id }),
    ]);
    expect(issued.map((r) => r.status).sort()).toEqual([201, 409]);
    const invoice = issued.find((r) => r.status === 201)!.body;
    expect(invoice).toMatchObject({ total: 105, taxRate: 0.05, amountPaid: 0 });
  });

  it('applies a payment once however often it is recorded', async () => {
    const { order } = await routedOrder();
    const invoice = (
      await h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id })
        .expect(201)
    ).body;
    const reference = `FT-${uniq()}`;

    // A double click: the same payment twice at the same moment.
    const doubled = await Promise.all([
      pay(invoice.id, 40, reference),
      pay(invoice.id, 40, reference),
    ]);
    expect(doubled.map((r) => r.status)).toEqual([201, 201]);
    expect(doubled.map((r) => r.body.replayed).sort()).toEqual([false, true]);
    expect(doubled[0].body.payment.id).toBe(doubled[1].body.payment.id);

    // A retry after a timeout: same reference, same amount, later.
    const retried = await pay(invoice.id, 40, reference).expect(201);
    expect(retried.body).toMatchObject({
      replayed: true,
      invoice: { amountPaid: 40, balance: 65, status: 'ISSUED' },
    });

    // The same reference for a different amount is two payments claiming one
    // identity — refused, with the amount already on record.
    const clash = await pay(invoice.id, 41, reference).expect(409);
    expect(clash.body.details).toEqual({ reference, recordedAmount: 40 });

    // Two different payments at once both land, and settle it exactly.
    const settled = await Promise.all([
      pay(invoice.id, 30, `FT-${uniq()}`),
      pay(invoice.id, 35, `FT-${uniq()}`),
    ]);
    expect(settled.map((r) => r.status)).toEqual([201, 201]);

    const buyerView = await h.http
      .get(`/api/v1/invoices/${invoice.id}`)
      .set(bearer(buyerToken))
      .expect(200);
    expect(buyerView.body).toMatchObject({
      status: 'PAID',
      amountPaid: 105,
      balance: 0,
      seller: 'Propanet',
    });
    expect(buyerView.body.payments).toHaveLength(3);
    expect(buyerView.body).not.toHaveProperty('supplierBusinessId');
    const orderNow = await h.http
      .get(`/api/v1/orders/${order.id}`)
      .set(bearer(buyerToken))
      .expect(200);
    expect(orderNow.body.paymentStatus).toBe('PAID');

    // Nothing more can be paid, and nothing malformed is accepted.
    await pay(invoice.id, 0.01, `FT-${uniq()}`).expect(400);
    await pay(invoice.id, 0.001, `FT-${uniq()}`).expect(400);
    await pay(invoice.id, 1, '  ').expect(400);
    await pay(invoice.id, 1, 'DROP TABLE;').expect(400);
  });

  it("keeps the buyer's invoice from the supplier entirely", async () => {
    const { order } = await routedOrder();
    const invoice = (
      await h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id })
        .expect(201)
    ).body;
    await h.http
      .get(`/api/v1/invoices/${invoice.id}`)
      .set(bearer(sellerToken))
      .expect(404);
    const list = await h.http
      .get('/api/v1/invoices')
      .set(bearer(sellerToken))
      .expect(200);
    expect(list.body.data).toEqual([]);
    await h.http
      .get('/api/v1/invoices')
      .query({ role: 'supplier' })
      .set(bearer(sellerToken))
      .expect(400);
  });

  it('marks an unpaid invoice overdue, and its order with it', async () => {
    const { order } = await routedOrder();
    const invoice = (
      await h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id })
        .expect(201)
    ).body;
    await asSystemDb(h, (tx) =>
      tx.invoice.updateMany({
        where: { id: invoice.id },
        data: { dueDate: new Date(Date.now() - 864e5) },
      }),
    );
    // This run marks it, or a concurrent one does: the sweep is idempotent.
    await runWork(h);
    await eventually(async () => {
      const overdue = await h.http
        .get(`/api/v1/invoices/${invoice.id}`)
        .set(bearer(buyerToken))
        .expect(200);
      expect(overdue.body.status).toBe('OVERDUE');
    });
    const orderNow = await h.http
      .get(`/api/v1/orders/${order.id}`)
      .set(bearer(buyerToken))
      .expect(200);
    expect(orderNow.body.paymentStatus).toBe('OVERDUE');

    await pay(invoice.id, 105, `FT-${uniq()}`).expect(201);
    const paid = await h.http
      .get(`/api/v1/orders/${order.id}`)
      .set(bearer(buyerToken))
      .expect(200);
    expect(paid.body.paymentStatus).toBe('PAID');
  });

  it('voids only an unpaid invoice, and lets the order be invoiced again', async () => {
    const { order } = await routedOrder();
    const invoice = (
      await h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id })
        .expect(201)
    ).body;
    await h.http
      .post(`/platform/v1/invoices/${invoice.id}/void`)
      .set(staff(h))
      .send({ reason: 'Wrong billing address' })
      .expect(200)
      .expect((res) =>
        expect(res.body).toMatchObject({
          status: 'VOID',
          voidReason: 'Wrong billing address',
          balance: 0,
        }),
      );
    await pay(invoice.id, 10, `FT-${uniq()}`).expect(400);

    const reissued = (
      await h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id })
        .expect(201)
    ).body;
    await pay(reissued.id, 10, `FT-${uniq()}`).expect(201);
    await h.http
      .post(`/platform/v1/invoices/${reissued.id}/void`)
      .set(staff(h))
      .send({ reason: 'x' })
      .expect(400);
  });

  it('owes the supplier its cost on delivery, and pays it once', async () => {
    const { order } = await routedOrder();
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

    // The supplier sees what Propanet owes it: its own cost, 70 + 5%.
    const owed = await h.http
      .get('/api/v1/payables')
      .set(bearer(sellerToken))
      .expect(200);
    const payable = owed.body.data.find(
      (p: { purchaseOrderId: string }) => p.purchaseOrderId === po.id,
    );
    expect(payable).toMatchObject({
      status: 'OPEN',
      amount: 73.5,
      balance: 73.5,
      payer: 'Propanet',
    });
    // The buyer has no way to it.
    await h.http
      .get(`/api/v1/payables/${payable.id}`)
      .set(bearer(buyerToken))
      .expect(403);

    await h.http
      .patch(`/platform/v1/payables/${payable.id}`)
      .set(staff(h))
      .send({
        supplierInvoiceRef: 'ACME-INV-2231',
        dueDate: new Date(Date.now() + 30 * 864e5).toISOString(),
      })
      .expect(200);

    const reference = `WIRE-${uniq()}`;
    const payOut = (amount: number, ref: string) =>
      h.http
        .post(`/platform/v1/payables/${payable.id}/payments`)
        .set(staff(h))
        .send({ amount, reference: ref });
    const twice = await Promise.all([
      payOut(50, reference),
      payOut(50, reference),
    ]);
    expect(twice.map((r) => r.status)).toEqual([201, 201]);
    expect(twice.map((r) => r.body.replayed).sort()).toEqual([false, true]);
    await payOut(60, reference).expect(409);
    await payOut(30, `WIRE-${uniq()}`).expect(400); // more than the 23.50 owed
    const last = await payOut(23.5, `WIRE-${uniq()}`).expect(201);
    expect(last.body.payable).toMatchObject({ status: 'PAID', balance: 0 });

    const supplierView = await h.http
      .get(`/api/v1/payables/${payable.id}`)
      .set(bearer(sellerToken))
      .expect(200);
    expect(supplierView.body).toMatchObject({
      status: 'PAID',
      supplierInvoiceRef: 'ACME-INV-2231',
    });
    expect(supplierView.body.payments).toHaveLength(2);
    await h.http
      .post(`/platform/v1/payables/${payable.id}/void`)
      .set(staff(h))
      .send({ reason: 'x' })
      .expect(400);
  });

  it("reports Propanet's margin and what it owes on the staff dashboard", async () => {
    const metrics = await h.http
      .get('/platform/v1/metrics')
      .set(staff(h))
      .expect(200);
    expect(metrics.body).toMatchObject({
      margin: {
        deliveredSales: expect.any(Number),
        deliveredCost: expect.any(Number),
        delivered: expect.any(Number),
      },
      payables: { open: expect.any(Number), outstanding: expect.any(Number) },
      productRequests: { pending: expect.any(Number) },
      work: { pending: expect.any(Number), failed: expect.any(Number) },
    });
  });
});
