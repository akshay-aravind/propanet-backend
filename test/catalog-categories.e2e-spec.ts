/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
/**
 * Buyers limited to catalogue categories, end to end against real RLS: staff set a
 * business's categories, and every buyer path — browse, the category facet, a product
 * page, its price, the saved list, the basket and checkout — admits only products in them. An empty list is the whole catalogue again,
 * and another buyer is never affected.
 */
import {
  Harness,
  Provisioned,
  asSystemDb,
  bearer,
  bootHarness,
  catalogProduct,
  provision,
  signIn,
  staff,
  uniq,
} from './harness';

describe('Buyer catalogue categories (e2e)', () => {
  let h: Harness;
  let sellerToken: string;
  let buyer: Provisioned;
  let buyerToken: string;
  let otherToken: string;
  let inside: { id: string; category: string };
  let outside: { id: string; category: string };

  beforeAll(async () => {
    h = await bootHarness();
    const seller = await provision(h, { canBuy: false, canSell: true });
    sellerToken = (await signIn(h, seller)).accessToken;
    buyer = await provision(h, { canBuy: true, canSell: false });
    buyerToken = (await signIn(h, buyer)).accessToken;
    const other = await provision(h, { canBuy: true, canSell: false });
    otherToken = (await signIn(h, other)).accessToken;

    inside = await catalogProduct(h, sellerToken, {
      category: `Dairy ${uniq()}`,
    });
    outside = await catalogProduct(h, sellerToken, {
      category: `Bakery ${uniq()}`,
    });
  });

  afterAll(async () => {
    await h.close();
  });

  const setCategories = (categories: string[], expected = 200) =>
    h.http
      .put(`/platform/v1/businesses/${buyer.businessId}/catalog-categories`)
      .set(staff(h))
      .send({ categories, reason: 'Contracted for dairy only' })
      .expect(expected);

  const browseIds = async (token: string, query: Record<string, string>) =>
    (
      await h.http
        .get('/api/v1/catalog')
        .query({ limit: 60, ...query })
        .set(bearer(token))
        .expect(200)
    ).body.data.map((p: { id: string }) => p.id);

  it('staff see the catalogue categories to choose from', async () => {
    const res = await h.http
      .get('/platform/v1/catalog/categories')
      .set(staff(h))
      .expect(200);
    const dairy = res.body.find(
      (c: { category: string }) => c.category === inside.category,
    );
    expect(dairy).toMatchObject({ count: 1, listedCount: 1 });
  });

  it('a tenant cannot set its own categories', async () => {
    await h.http
      .put(`/platform/v1/businesses/${buyer.businessId}/catalog-categories`)
      .set(bearer(buyerToken))
      .send({ categories: [] })
      .expect(401);
  });

  it('staff set the categories; trimmed, de-duplicated and audited', async () => {
    const res = await setCategories([
      ` ${inside.category} `,
      inside.category,
      '  ',
    ]);
    expect(res.body.catalogCategories).toEqual([inside.category]);

    const detail = await h.http
      .get(`/platform/v1/businesses/${buyer.businessId}`)
      .set(staff(h))
      .expect(200);
    expect(detail.body.catalogCategories).toEqual([inside.category]);

    // Read as Propanet: audit_log is behind RLS, and the bare client has no context.
    const audit = await asSystemDb(h, (tx) =>
      tx.auditLog.findFirst({
        where: {
          businessId: buyer.businessId,
          action: 'business.catalog_categories_update',
        },
        select: { actorType: true },
      }),
    );
    expect(audit?.actorType).toBe('employee');
  });

  it('browse and the facet show only the buyer categories', async () => {
    const ids = await browseIds(buyerToken, { search: '' });
    expect(ids).not.toContain(outside.id);
    expect(
      await browseIds(buyerToken, { category: inside.category }),
    ).toContain(inside.id);
    // Asking for another category narrows the scope; it does not replace it.
    expect(await browseIds(buyerToken, { category: outside.category })).toEqual(
      [],
    );

    const facet = await h.http
      .get('/api/v1/catalog/categories')
      .set(bearer(buyerToken))
      .expect(200);
    const names = facet.body.map((c: { category: string }) => c.category);
    expect(names).toEqual([inside.category]);
  });

  it('a product outside them is not found, and cannot be priced', async () => {
    await h.http
      .get(`/api/v1/catalog/${inside.id}`)
      .set(bearer(buyerToken))
      .expect(200);
    await h.http
      .get(`/api/v1/catalog/${outside.id}`)
      .set(bearer(buyerToken))
      .expect(404);
    await h.http
      .get(`/api/v1/catalog/${outside.id}/price`)
      .query({ quantity: 1 })
      .set(bearer(buyerToken))
      .expect(404);
  });

  it('cannot be saved or basketed', async () => {
    await h.http
      .post('/api/v1/procurement/list')
      .set(bearer(buyerToken))
      .send({ productId: outside.id })
      .expect(404);
    await h.http
      .put(`/api/v1/procurement/cart/items/${outside.id}`)
      .set(bearer(buyerToken))
      .send({ quantity: 2 })
      .expect(404);
  });

  it('another buyer still shops the whole catalogue', async () => {
    await h.http
      .get(`/api/v1/catalog/${outside.id}`)
      .set(bearer(otherToken))
      .expect(200);
  });

  it('a line basketed before the change is unavailable and checkout refuses it', async () => {
    await setCategories([]);
    await h.http
      .put(`/api/v1/procurement/cart/items/${outside.id}`)
      .set(bearer(buyerToken))
      .send({ quantity: 2 })
      .expect(200);
    await h.http
      .post('/api/v1/procurement/list')
      .set(bearer(buyerToken))
      .send({ productId: outside.id })
      .expect(201);

    await setCategories([inside.category]);

    const cart = await h.http
      .get('/api/v1/procurement/cart')
      .set(bearer(buyerToken))
      .expect(200);
    expect(cart.body.items).toHaveLength(0);
    expect(cart.body.unavailable).toEqual([{ productId: outside.id }]);

    const list = await h.http
      .get('/api/v1/procurement/list')
      .set(bearer(buyerToken))
      .expect(200);
    expect(list.body.unavailableCount).toBe(1);

    const checkout = await h.http
      .post('/api/v1/orders/checkout')
      .set(bearer(buyerToken))
      .send({})
      .expect(409);
    expect(checkout.body.details.productIds).toEqual([outside.id]);
  });

  it('an empty list restores the whole catalogue', async () => {
    const res = await setCategories([]);
    expect(res.body.catalogCategories).toEqual([]);
    await h.http
      .get(`/api/v1/catalog/${outside.id}`)
      .set(bearer(buyerToken))
      .expect(200);
  });
});
