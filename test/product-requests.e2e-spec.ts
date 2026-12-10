/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument */
/**
 * How a supplier comes to sell a product, end to end against real RLS: it asks
 * (a product request), and Propanet either adds it to a catalogue product that
 * already exists — the same product, another supplier — or creates a new one. The
 * approved request becomes the supplier's product with the terms it asked for, and
 * buyers can order it at once. The supplier never learns which of Propanet's products
 * it supplies.
 */
import {
  Harness,
  Provisioned,
  asTenantDb,
  bearer,
  bootHarness,
  catalogProduct,
  checkoutOne,
  provision,
  signIn,
  staff,
  staffOrder,
  text,
  uniq,
} from './harness';

describe('Product requests (e2e)', () => {
  let h: Harness;
  let supplierA: Provisioned;
  let supplierB: Provisioned;
  let tokenA: string;
  let tokenB: string;
  let buyerToken: string;

  beforeAll(async () => {
    h = await bootHarness();
    supplierA = await provision(h, { canBuy: false, canSell: true });
    supplierB = await provision(h, { canBuy: false, canSell: true });
    tokenA = (await signIn(h, supplierA)).accessToken;
    tokenB = (await signIn(h, supplierB)).accessToken;
    const buyer = await provision(h, { canBuy: true, canSell: false });
    buyerToken = (await signIn(h, buyer)).accessToken;
  });

  afterAll(async () => {
    await h.close();
  });

  const ask = (token: string, overrides: Record<string, unknown> = {}) =>
    h.http
      .post('/api/v1/product-requests')
      .set(bearer(token))
      .send({
        name: `Basmati rice 5kg ${uniq()}`,
        sku: `RICE-${uniq()}`,
        category: `Grains ${uniq()}`,
        unit: 'bag',
        price: 20,
        stock: 300,
        leadTimeDays: 2,
        note: 'Ships from Al Quoz',
        ...overrides,
      });

  it('adds a supplier to a product Propanet already sells', async () => {
    const existing = await catalogProduct(h, tokenA, { cost: 22, price: 30 });
    const request = (
      await ask(tokenB, { category: existing.category }).expect(201)
    ).body;
    expect(request).toMatchObject({
      status: 'PENDING',
      availableActions: ['WITHDRAW'],
    });
    expect(request).not.toHaveProperty('catalogProductId');

    // Staff see it in the queue with the existing product suggested.
    const detail = (
      await h.http
        .get(`/platform/v1/product-requests/${request.id}`)
        .set(staff(h))
        .expect(200)
    ).body;
    expect(detail.supplier.id).toBe(supplierB.businessId);
    expect(detail.matches.map((m: { id: string }) => m.id)).toContain(
      existing.id,
    );

    const approved = (
      await h.http
        .post(`/platform/v1/product-requests/${request.id}/approve`)
        .set(staff(h))
        .send({ catalogProductId: existing.id, note: 'Welcome aboard' })
        .expect(200)
    ).body;
    expect(approved).toMatchObject({
      status: 'APPROVED',
      catalogProduct: { id: existing.id },
    });

    // B now has the product, with its own code and terms, and the catalogue's name.
    const mine = (
      await h.http
        .get(`/api/v1/products/${approved.offerId}`)
        .set(bearer(tokenB))
        .expect(200)
    ).body;
    expect(mine).toMatchObject({
      sku: request.sku,
      price: 20,
      stock: 300,
      leadTimeDays: 2,
      status: 'PUBLISHED',
      listed: true,
      sourced: true,
    });

    // The supplier reads the decision — never which Propanet product it is.
    const list = (
      await h.http
        .get('/api/v1/product-requests')
        .set(bearer(tokenB))
        .expect(200)
    ).body;
    const seen = list.data.find((r: { id: string }) => r.id === request.id);
    expect(seen).toMatchObject({
      status: 'APPROVED',
      decisionNote: 'Welcome aboard',
      offerId: approved.offerId,
      availableActions: [],
    });
    expect(text(list)).not.toContain(existing.id);
    expect(text(list)).not.toContain(existing.sku);

    // B is the cheaper source now, so the next order goes to B.
    const order = await checkoutOne(h, buyerToken, existing.id, 10);
    const routed = await staffOrder(h, order.id);
    expect(routed.supplierBusinesses).toEqual([
      expect.objectContaining({ id: supplierB.businessId }),
    ]);

    // A second request for the same product by the same supplier is refused.
    const again = (
      await ask(tokenB, { category: existing.category }).expect(201)
    ).body;
    await h.http
      .post(`/platform/v1/product-requests/${again.id}/approve`)
      .set(staff(h))
      .send({ catalogProductId: existing.id })
      .expect(409);
  });

  it('creates a new catalogue product from a request, priced from its cost', async () => {
    const request = (await ask(tokenA).expect(201)).body;
    const approved = (
      await h.http
        .post(`/platform/v1/product-requests/${request.id}/approve`)
        .set(staff(h))
        .send({
          product: {
            name: 'Basmati Rice 5 kg',
            category: request.category,
            pricing: { method: 'MARKUP_PERCENT', value: 25 },
            status: 'ACTIVE',
          },
        })
        .expect(200)
    ).body;
    const productId = approved.catalogProduct.id;

    // Listed to buyers at Propanet's price, with nothing of the supplier.
    const shown = (
      await h.http
        .get(`/api/v1/catalog/${productId}`)
        .set(bearer(buyerToken))
        .expect(200)
    ).body;
    expect(shown).toMatchObject({
      name: 'Basmati Rice 5 kg',
      price: 25,
      unit: 'bag',
      stock: 300,
    });
    expect(text(shown)).not.toContain(request.sku);
    expect(text(shown)).not.toContain('Al Quoz');
  });

  it('lets staff decline with a reason, and the supplier withdraw while pending', async () => {
    const declined = (await ask(tokenA).expect(201)).body;
    await h.http
      .post(`/platform/v1/product-requests/${declined.id}/reject`)
      .set(staff(h))
      .send({ reason: '' })
      .expect(400);
    await h.http
      .post(`/platform/v1/product-requests/${declined.id}/reject`)
      .set(staff(h))
      .send({ reason: 'We do not stock rice' })
      .expect(200);
    // Decided once.
    await h.http
      .post(`/platform/v1/product-requests/${declined.id}/approve`)
      .set(staff(h))
      .send({
        product: {
          name: 'x',
          category: 'x',
          pricing: { method: 'MANUAL', value: 1 },
        },
      })
      .expect(409);
    await h.http
      .post(`/api/v1/product-requests/${declined.id}/withdraw`)
      .set(bearer(tokenA))
      .expect(409);

    const withdrawn = (await ask(tokenA).expect(201)).body;
    const after = (
      await h.http
        .post(`/api/v1/product-requests/${withdrawn.id}/withdraw`)
        .set(bearer(tokenA))
        .expect(200)
    ).body;
    expect(after.status).toBe('WITHDRAWN');
    await h.http
      .post(`/platform/v1/product-requests/${withdrawn.id}/approve`)
      .set(staff(h))
      .send({
        product: {
          name: 'x',
          category: 'x',
          pricing: { method: 'MANUAL', value: 1 },
        },
      })
      .expect(409);
  });

  it('keeps each supplier to its own requests, and staff decisions to staff', async () => {
    const request = (await ask(tokenA).expect(201)).body;
    await h.http
      .post(`/api/v1/product-requests/${request.id}/withdraw`)
      .set(bearer(tokenB))
      .expect(404);
    const rows = await asTenantDb(h, supplierB.businessId, (tx) =>
      tx.productRequest.findMany({ where: { id: request.id } }),
    );
    expect(rows).toEqual([]);
    await h.http
      .post(`/platform/v1/product-requests/${request.id}/approve`)
      .set(bearer(tokenA))
      .send({})
      .expect(401);
    // A buyer is not set up to sell, so it cannot ask.
    await ask(buyerToken).expect(403);
    // Exactly one of an existing product or a new one.
    await h.http
      .post(`/platform/v1/product-requests/${request.id}/approve`)
      .set(staff(h))
      .send({})
      .expect(400);
  });
});
