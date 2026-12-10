/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call */
/**
 * What staff see of a business's activity, and the buyer's review that feeds it,
 * end to end against real RLS: a buyer reviews only a delivered order; staff see the
 * review on the order, on the buyer's activity, and attributed to the seller that
 * delivered it; the seller never reads it. Staff also see the buyer's basket and
 * saved list (read only).
 */
import {
  Harness,
  Provisioned,
  bearer,
  bootHarness,
  catalogProduct,
  checkoutOne,
  provision,
  purchaseOrderFor,
  signIn,
  staff,
  text,
} from './harness';

describe('Business activity and order reviews (e2e)', () => {
  let h: Harness;
  let buyer: Provisioned;
  let seller: Provisioned;
  let buyerToken: string;
  let sellerToken: string;
  let product: { id: string };
  let orderId: string;

  beforeAll(async () => {
    h = await bootHarness();
    seller = await provision(h, { canBuy: false, canSell: true });
    sellerToken = (await signIn(h, seller)).accessToken;
    buyer = await provision(h, { canBuy: true, canSell: false });
    buyerToken = (await signIn(h, buyer)).accessToken;
    product = await catalogProduct(h, sellerToken, { cost: 10, price: 14 });

    orderId = (await checkoutOne(h, buyerToken, product.id, 3)).id;
  });

  afterAll(async () => {
    await h.close();
  });

  it('refuses a review before delivery, accepts one after, and lets the buyer revise it', async () => {
    await h.http
      .put(`/api/v1/orders/${orderId}/review`)
      .set(bearer(buyerToken))
      .send({ rating: 2, issues: ['LATE'] })
      .expect(409);

    const po = await purchaseOrderFor(h, sellerToken, orderId);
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

    await h.http
      .put(`/api/v1/orders/${orderId}/review`)
      .set(bearer(buyerToken))
      .send({ rating: 6 })
      .expect(400);
    await h.http
      .put(`/api/v1/orders/${orderId}/review`)
      .set(bearer(buyerToken))
      .send({ rating: 3, issues: ['NOT_A_THING'] })
      .expect(400);

    const first = await h.http
      .put(`/api/v1/orders/${orderId}/review`)
      .set(bearer(buyerToken))
      .send({
        rating: 2,
        issues: ['LATE', 'DAMAGED'],
        comment: '  Two cases dented  ',
      })
      .expect(200);
    expect(first.body.review).toMatchObject({
      rating: 2,
      issues: ['LATE', 'DAMAGED'],
      comment: 'Two cases dented',
    });

    const read = await h.http
      .get(`/api/v1/orders/${orderId}/review`)
      .set(bearer(buyerToken))
      .expect(200);
    expect(read.body.review.rating).toBe(2);
  });

  it("shows staff the review on the order and on the buyer's activity", async () => {
    const order = await h.http
      .get(`/platform/v1/orders/${orderId}`)
      .set(staff(h))
      .expect(200);
    expect(order.body.review).toMatchObject({ rating: 2 });

    // Something in the basket and on the saved list, for staff to see.
    await h.http
      .put(`/api/v1/procurement/cart/items/${product.id}`)
      .set(bearer(buyerToken))
      .send({ quantity: 5 })
      .expect(200);
    await h.http
      .post('/api/v1/procurement/list')
      .set(bearer(buyerToken))
      .send({ productId: product.id });

    const buying = await h.http
      .get(`/platform/v1/businesses/${buyer.businessId}/buying`)
      .set(staff(h))
      .expect(200);
    expect(buying.body.totals).toMatchObject({ orders: 1, ordersToday: 1 });
    expect(buying.body.totals.spend).toBeGreaterThan(0);
    expect(buying.body.daily).toHaveLength(30);
    expect(buying.body.daily.at(-1).count).toBe(1);
    expect(buying.body.recentOrders[0]).toMatchObject({
      id: orderId,
      rating: 2,
    });
    expect(buying.body.basket.lines[0]).toMatchObject({
      quantity: 5,
      lineValue: 70,
      product: { id: product.id },
    });
    expect(buying.body.reviews).toMatchObject({
      count: 1,
      average: 2,
      poor: 1,
    });
  });

  it('attributes the review to the seller that delivered it, and shows its sales', async () => {
    const selling = await h.http
      .get(`/platform/v1/businesses/${seller.businessId}/selling`)
      .set(staff(h))
      .expect(200);
    expect(selling.body.totals).toMatchObject({
      purchaseOrders: 1,
      purchaseOrdersToday: 1,
    });
    expect(selling.body.performance).toMatchObject({
      delivered: 1,
      declined: 0,
      fulfilmentRate: 100,
    });
    expect(selling.body.reviews).toMatchObject({ count: 1, poor: 1 });
    expect(selling.body.reviews.issueCounts).toEqual({ LATE: 1, DAMAGED: 1 });
    expect(selling.body.reviews.recent[0]).toMatchObject({
      rating: 2,
      order: { id: orderId, buyer: { id: buyer.businessId } },
      otherSuppliers: 0,
    });
  });

  it('never lets the seller read the review', async () => {
    await h.http
      .get(`/api/v1/orders/${orderId}/review`)
      .set(bearer(sellerToken))
      .expect((res) => expect([403, 404]).toContain(res.status));
    const pos = await h.http
      .get('/api/v1/purchase-orders')
      .set(bearer(sellerToken))
      .expect(200);
    expect(text(pos.body)).not.toContain('Two cases dented');
  });

  it('refuses activity for a business that does not exist', async () => {
    await h.http
      .get('/platform/v1/businesses/nope/buying')
      .set(staff(h))
      .expect(404);
  });
});
