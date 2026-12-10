/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument */
/**
 * A seller's products as Propanet manages them, end to end against real RLS: the
 * product template (brand, pack size, barcode, specification) on a catalogue product
 * and what a buyer sees of it; assigning a catalogue product to a seller; blocking and
 * unblocking a seller's product; and a product request matched by its barcode.
 */
import {
  Harness,
  Provisioned,
  bearer,
  bootHarness,
  checkoutOne,
  provision,
  signIn,
  staff,
  staffOrder,
  text,
  uniq,
} from './harness';

describe('Seller products (e2e)', () => {
  let h: Harness;
  let seller: Provisioned;
  let sellerToken: string;
  let buyerToken: string;
  let productId: string;
  const gtin = `629${Math.floor(1e9 + Math.random() * 9e9)}`;

  beforeAll(async () => {
    h = await bootHarness();
    seller = await provision(h, { canBuy: false, canSell: true });
    sellerToken = (await signIn(h, seller)).accessToken;
    const buyer = await provision(h, { canBuy: true, canSell: false });
    buyerToken = (await signIn(h, buyer)).accessToken;

    const created = await h.http
      .post('/platform/v1/catalog')
      .set(staff(h))
      .send({
        name: `Fresh Laban ${uniq()}`,
        category: `Dairy ${uniq()}`,
        unit: 'case',
        brand: 'Al Ain',
        packSize: '12 × 1 L',
        gtin: gtin.replace(/(\d{4})/g, '$1 '),
        specifications: [
          { label: 'Storage', value: 'Chilled, 2–4 °C' },
          { label: 'Shelf life', value: '10 days' },
        ],
        pricing: { method: 'MANUAL', value: 30 },
        status: 'ACTIVE',
      })
      .expect(201);
    productId = created.body.id;
  });

  afterAll(async () => {
    await h.close();
  });

  it('stores the template, and shows buyers all of it but the barcode', async () => {
    const detail = await h.http
      .get(`/platform/v1/catalog/${productId}`)
      .set(staff(h))
      .expect(200);
    expect(detail.body).toMatchObject({
      brand: 'Al Ain',
      packSize: '12 × 1 L',
      gtin,
      specifications: [
        { label: 'Storage', value: 'Chilled, 2–4 °C' },
        { label: 'Shelf life', value: '10 days' },
      ],
    });

    const found = await h.http
      .get('/platform/v1/catalog')
      .query({ search: gtin })
      .set(staff(h))
      .expect(200);
    expect(found.body.data.map((p: { id: string }) => p.id)).toEqual([
      productId,
    ]);

    const seen = await h.http
      .get(`/api/v1/catalog/${productId}`)
      .set(bearer(buyerToken))
      .expect(200);
    expect(seen.body).toMatchObject({ brand: 'Al Ain', packSize: '12 × 1 L' });
    expect(seen.body.specifications).toHaveLength(2);

    await h.http
      .post('/platform/v1/catalog')
      .set(staff(h))
      .send({
        name: 'Bad barcode',
        category: 'x',
        gtin: '12345',
        pricing: { method: 'MANUAL', value: 1 },
      })
      .expect(400);
  });

  it('assigns a catalogue product to a seller, once, on agreed terms', async () => {
    const sku = `LB-${uniq()}`;
    const assigned = await h.http
      .post('/platform/v1/offers')
      .set(staff(h))
      .send({
        businessId: seller.businessId,
        catalogProductId: productId,
        sku,
        price: 22,
        stock: 80,
        leadTimeDays: 1,
      })
      .expect(201);
    expect(assigned.body).toMatchObject({ sku, price: 22, listed: true });

    // The seller has it, with the catalogue's wording and its own terms.
    const mine = await h.http
      .get(`/api/v1/products/${assigned.body.id}`)
      .set(bearer(sellerToken))
      .expect(200);
    expect(mine.body).toMatchObject({
      sku,
      price: 22,
      stock: 80,
      sourced: true,
      blocked: false,
    });

    // Staff see it on the seller's business, selling, with its sell price.
    const list = await h.http
      .get('/platform/v1/products')
      .query({ businessId: seller.businessId, state: 'selling' })
      .set(staff(h))
      .expect(200);
    expect(list.body.data[0]).toMatchObject({
      id: assigned.body.id,
      state: 'selling',
      sellPrice: 30,
      catalogProduct: { id: productId, brand: 'Al Ain' },
    });

    await h.http
      .post('/platform/v1/offers')
      .set(staff(h))
      .send({
        businessId: seller.businessId,
        catalogProductId: productId,
        sku: `X-${uniq()}`,
        price: 1,
        stock: 1,
      })
      .expect(409);
  });

  it('blocks a seller product: no new orders, the seller sees why; unblocking restores it', async () => {
    const offer = (
      await h.http
        .get('/platform/v1/products')
        .query({ businessId: seller.businessId, catalogProductId: productId })
        .set(staff(h))
        .expect(200)
    ).body.data[0];

    await h.http
      .post(`/platform/v1/offers/${offer.id}/block`)
      .set(staff(h))
      .send({ reason: '' })
      .expect(400);
    await h.http
      .post(`/platform/v1/offers/${offer.id}/block`)
      .set(staff(h))
      .send({ reason: 'Quality complaint under review' })
      .expect(200);

    const mine = await h.http
      .get(`/api/v1/products/${offer.id}`)
      .set(bearer(sellerToken))
      .expect(200);
    expect(mine.body).toMatchObject({
      blocked: true,
      blockedReason: 'Quality complaint under review',
      listed: false,
    });
    // Offering it again does not lift Propanet's block.
    await h.http
      .patch(`/api/v1/products/${offer.id}/listing`)
      .set(bearer(sellerToken))
      .send({ published: true })
      .expect(200);
    expect(
      (
        await h.http
          .get(`/api/v1/products/${offer.id}`)
          .set(bearer(sellerToken))
          .expect(200)
      ).body.listed,
    ).toBe(false);
    // With its only supplier blocked, buyers cannot be supplied.
    const shown = await h.http
      .get(`/api/v1/catalog/${productId}`)
      .set(bearer(buyerToken))
      .expect(200);
    expect(shown.body.stock).toBe(0);

    await h.http
      .post(`/platform/v1/offers/${offer.id}/unblock`)
      .set(staff(h))
      .expect(200);
    const order = await checkoutOne(h, buyerToken, productId, 2);
    const routed = await staffOrder(h, order.id);
    expect(routed.supplierBusinesses).toEqual([
      expect.objectContaining({ id: seller.businessId }),
    ]);
  });

  it('matches a request to the product with the same barcode first', async () => {
    const other = await provision(h, { canBuy: false, canSell: true });
    const otherToken = (await signIn(h, other)).accessToken;
    const request = (
      await h.http
        .post('/api/v1/product-requests')
        .set(bearer(otherToken))
        .send({
          name: 'Laban drink 1 litre',
          sku: `REQ-${uniq()}`,
          category: 'Beverages',
          brand: 'Al Ain',
          packSize: '12 × 1 L',
          gtin,
          price: 21,
          stock: 50,
        })
        .expect(201)
    ).body;
    expect(request).toMatchObject({ brand: 'Al Ain', gtin });

    const detail = (
      await h.http
        .get(`/platform/v1/product-requests/${request.id}`)
        .set(staff(h))
        .expect(200)
    ).body;
    expect(detail.matches[0]).toMatchObject({
      id: productId,
      matchedBy: 'BARCODE',
    });
    // The supplier's own view never names the catalogue product.
    const own = await h.http
      .get('/api/v1/product-requests')
      .set(bearer(otherToken))
      .expect(200);
    expect(text(own.body)).not.toContain(productId);
  });
});
