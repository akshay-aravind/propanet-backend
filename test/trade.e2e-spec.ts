/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call */
/**
 * The catalogue-to-delivery chain under the merchant-of-record model, against real
 * Postgres as the app role: Propanet's catalogue and prices, checkout, routing to a
 * supplier purchase order at the supplier's cost, fulfilment carried back to the
 * buyer, and what each party can and cannot see. Every race here runs for real —
 * a race cannot be proven with a mock.
 */
import {
  Harness,
  Provisioned,
  addUser,
  asTenantDb,
  bearer,
  bootHarness,
  catalogProduct,
  checkoutOne,
  numbersIn,
  offer,
  provision,
  purchaseOrderFor,
  route,
  signIn,
  staff,
  staffOrder,
  text,
  uniq,
} from './harness';

describe('Trade: catalogue → order → purchase order (e2e)', () => {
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

  const offerStock = async (offerId: string, token = sellerToken) =>
    (
      await h.http
        .get(`/api/v1/products/${offerId}`)
        .set(bearer(token))
        .expect(200)
    ).body.stock as number;

  const buyerOrder = async (orderId: string) =>
    (
      await h.http
        .get(`/api/v1/orders/${orderId}`)
        .set(bearer(buyerToken))
        .expect(200)
    ).body;

  const movePo = (
    poId: string,
    status: string,
    extra = {},
    token = sellerToken,
  ) =>
    h.http
      .patch(`/api/v1/purchase-orders/${poId}/status`)
      .set(bearer(token))
      .send({ status, ...extra });

  describe("Propanet's catalogue", () => {
    it('shows buyers Propanet products at Propanet prices, and nothing of the supplier', async () => {
      const product = await catalogProduct(h, sellerToken, {
        cost: 13.37,
        price: 19.99,
        offerOverrides: {
          description: 'Acme Foods finest, from our Jebel Ali plant',
          images: ['https://cdn.acme-supplier.example/p.png'],
        },
      });

      const browse = await h.http
        .get('/api/v1/catalog')
        .query({ category: product.category })
        .set(bearer(buyerToken))
        .expect(200);
      expect(browse.body.data).toHaveLength(1);
      const item = browse.body.data[0];
      expect(item).toMatchObject({
        id: product.id,
        price: 19.99,
        sku: expect.stringMatching(/^PN-\d{6,}$/),
        images: [],
        description: null,
      });

      const one = await h.http
        .get(`/api/v1/catalog/${product.id}`)
        .set(bearer(buyerToken))
        .expect(200);

      for (const body of [browse.body, one.body]) {
        const all = text(body);
        expect(all).not.toContain(seller.businessId);
        expect(all).not.toContain(product.offerId);
        expect(all).not.toContain(product.offerSku);
        expect(numbersIn(body)).not.toContain(13.37);
        expect(all.toLowerCase()).not.toContain('acme');
        expect(body).not.toHaveProperty('businessId');
      }
    });

    it('does not let a business Propanet set up only to sell shop the catalogue', async () => {
      const product = await catalogProduct(h, sellerToken);
      await h.http.get('/api/v1/catalog').set(bearer(sellerToken)).expect(403);
      await h.http
        .put(`/api/v1/procurement/cart/items/${product.id}`)
        .set(bearer(sellerToken))
        .send({ quantity: 1 })
        .expect(403);
    });

    it('keeps a draft catalogue product and every supplier offer out of reach', async () => {
      const draftOffer = await offer(h, sellerToken);
      const draft = await h.http
        .post('/platform/v1/catalog')
        .set(staff(h))
        .send({
          name: `Draft ${uniq()}`,
          category: draftOffer.category,
          offerId: draftOffer.id,
          pricing: { method: 'MARKUP_PERCENT', value: 25 },
        })
        .expect(201);
      expect(draft.body).toMatchObject({
        status: 'DRAFT',
        listed: false,
        price: 12.5,
      });

      await h.http
        .get(`/api/v1/catalog/${draft.body.id}`)
        .set(bearer(buyerToken))
        .expect(404);
      // A supplier offer id is not a catalogue id, and not in any buyer's reach.
      await h.http
        .get(`/api/v1/catalog/${draftOffer.id}`)
        .set(bearer(buyerToken))
        .expect(404);
      await h.http
        .put(`/api/v1/procurement/cart/items/${draftOffer.id}`)
        .set(bearer(buyerToken))
        .send({ quantity: 1 })
        .expect(404);
    });

    it("lets Propanet control the price: a supplier's cost change never moves it", async () => {
      const product = await catalogProduct(h, sellerToken, {
        cost: 10,
        price: 14,
      });
      await h.http
        .put(`/platform/v1/catalog/${product.id}/pricing`)
        .set(staff(h))
        .send({ method: 'MARKUP_PERCENT', value: 40, expectedPrice: 14 })
        .expect(200)
        .expect((res) => expect(res.body.price).toBe(14));

      // The supplier raises its cost. The buyer's price does not move…
      await h.http
        .patch(`/api/v1/products/${product.offerId}`)
        .set(bearer(sellerToken))
        .send({ price: 12 })
        .expect(200);
      const shown = await h.http
        .get(`/api/v1/catalog/${product.id}`)
        .set(bearer(buyerToken))
        .expect(200);
      expect(shown.body.price).toBe(14);

      // …and staff are told the price has drifted from its cost basis.
      const listed = await h.http
        .get('/platform/v1/catalog')
        .query({ search: product.sku })
        .set(staff(h))
        .expect(200);
      expect(listed.body.data[0]).toMatchObject({
        price: 14,
        currentCost: 12,
        costChanged: true,
        margin: { markup: 2 },
      });

      // A reprice from a stale screen is refused, not silently applied.
      await h.http
        .put(`/platform/v1/catalog/${product.id}/pricing`)
        .set(staff(h))
        .send({ method: 'MARKUP_PERCENT', value: 40, expectedPrice: 13 })
        .expect(409);
      const repriced = await h.http
        .put(`/platform/v1/catalog/${product.id}/pricing`)
        .set(staff(h))
        .send({ method: 'MARKUP_PERCENT', value: 40, expectedPrice: 14 })
        .expect(200);
      expect(repriced.body.price).toBe(16.8);
      expect(repriced.body.pricing).toMatchObject({
        pricingMethod: 'MARKUP_PERCENT',
        pricingValue: 40,
        costBasis: 12,
      });
    });

    it('shows combined availability across every offer supplying a product', async () => {
      const other = await provision(h, { canBuy: false, canSell: true });
      const otherToken = (await signIn(h, other)).accessToken;
      const product = await catalogProduct(h, sellerToken, { stock: 30 });
      const second = await offer(h, otherToken, { stock: 45 });
      await h.http
        .post(`/platform/v1/catalog/${product.id}/offers`)
        .set(staff(h))
        .send({ offerId: second.id })
        .expect(201);

      const combined = await h.http
        .get(`/api/v1/catalog/${product.id}`)
        .set(bearer(buyerToken))
        .expect(200);
      expect(combined.body.stock).toBe(75);

      // Withdrawing one offer takes its stock out, in the same transaction.
      await h.http
        .patch(`/api/v1/products/${second.id}/listing`)
        .set(bearer(otherToken))
        .send({ published: false })
        .expect(200);
      const after = await h.http
        .get(`/api/v1/catalog/${product.id}`)
        .set(bearer(buyerToken))
        .expect(200);
      expect(after.body.stock).toBe(30);
    });
  });

  describe('the database boundary (RLS as the app role)', () => {
    it("gives a buyer's context no path to supplier offers, sourcing or purchase orders", async () => {
      const product = await catalogProduct(h, sellerToken);
      const order = await checkoutOne(h, buyerToken, product.id, 1);
      const routed = await route(h, order.id, seller.businessId);
      const poId = routed.purchaseOrders[0].id as string;

      const seen = await asTenantDb(h, buyer.businessId, async (tx) => ({
        offers: await tx.product.count({
          where: { businessId: seller.businessId },
        }),
        sourcing: await tx.catalogProductSourcing.count(),
        purchaseOrders: await tx.purchaseOrder.count(),
        // Scoped to the one it could want: an unscoped count proves the same under
        // RLS but walks all 2M lines to find none.
        purchaseOrderLines: await tx.purchaseOrderLine.count({
          where: { purchaseOrderId: poId },
        }),
        payables: await tx.supplierPayable.count(),
        quoteSources: await tx.buyerQuoteSource.count(),
        work: await tx.pendingWork.count(),
        // The buyer's own order lines are a price snapshot it cannot rewrite.
        rewritten: (
          await tx.orderLine.updateMany({
            where: { orderId: order.id },
            data: { unitPrice: 0.01 },
          })
        ).count,
      }));
      expect(seen).toEqual({
        offers: 0,
        sourcing: 0,
        purchaseOrders: 0,
        purchaseOrderLines: 0,
        payables: 0,
        quoteSources: 0,
        work: 0,
        rewritten: 0,
      });
    });

    it("gives a supplier's context no path to buyer orders, invoices or Propanet's prices", async () => {
      const product = await catalogProduct(h, sellerToken);
      const order = await checkoutOne(h, buyerToken, product.id, 1);
      await route(h, order.id, seller.businessId);
      await h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id })
        .expect(201);

      const seen = await asTenantDb(h, seller.businessId, async (tx) => ({
        orders: await tx.order.count({ where: { id: order.id } }),
        orderLines: await tx.orderLine.count({ where: { orderId: order.id } }),
        events: await tx.orderEvent.count({ where: { orderId: order.id } }),
        invoices: await tx.invoice.count({ where: { orderId: order.id } }),
        sourcing: await tx.catalogProductSourcing.count(),
        quotes: await tx.buyerQuote.count(),
        ownPurchaseOrders: await tx.purchaseOrder.count({
          where: { orderId: order.id },
        }),
      }));
      expect(seen).toEqual({
        orders: 0,
        orderLines: 0,
        events: 0,
        invoices: 0,
        sourcing: 0,
        quotes: 0,
        ownPurchaseOrders: 1,
      });
    });
  });

  describe('orders', () => {
    it('places one set of orders even when checkout is submitted twice', async () => {
      const product = await catalogProduct(h, sellerToken);
      await h.http
        .put(`/api/v1/procurement/cart/items/${product.id}`)
        .set(bearer(buyerToken))
        .send({ quantity: 2 })
        .expect(200);

      const results = await Promise.all([
        h.http.post('/api/v1/orders/checkout').set(bearer(buyerToken)).send({}),
        h.http.post('/api/v1/orders/checkout').set(bearer(buyerToken)).send({}),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    });

    it('sells at Propanet price and buys at supplier cost, on two separate documents', async () => {
      const product = await catalogProduct(h, sellerToken, {
        cost: 7.5,
        price: 11.25,
        stock: 50,
      });
      const order = await checkoutOne(h, buyerToken, product.id, 4);

      // The buyer's order: Propanet's product, code and price. Nothing else.
      // Fixed price, and already with its supplier: checkout sends the purchase order.
      expect(order).toMatchObject({
        seller: 'Propanet',
        status: 'ASSIGNED',
        subtotal: 45,
        taxRate: 0.05,
      });
      expect(order.lines[0]).toMatchObject({
        productId: product.id,
        sku: product.sku,
        unitPrice: 11.25,
        quantity: 4,
      });
      for (const leak of [
        seller.businessId,
        product.offerId,
        product.offerSku,
      ]) {
        expect(text(order)).not.toContain(leak);
      }
      expect(numbersIn(order)).not.toContain(7.5);
      expect(order).not.toHaveProperty('supplierBusinessId');
      expect(order).not.toHaveProperty('quotationId');

      // Not in the routing queue: there is nothing for Propanet to do.
      const queue = await h.http
        .get('/platform/v1/orders')
        .query({ unassignedOnly: 'true', search: order.reference })
        .set(staff(h))
        .expect(200);
      expect(queue.body.data).toEqual([]);
      // Staff see the plan the buyer's price came from — the supplier, its cost at
      // the moment of ordering, Propanet's margin — already on a purchase order.
      const routed = await staffOrder(h, order.id);
      expect(routed).toMatchObject({
        status: 'ASSIGNED',
        supplierBusinesses: [{ id: seller.businessId }],
        margin: { markup: 15 },
        sourcing: {
          state: 'ROUTED',
          costAtOrder: 30,
          plannedCost: 30,
          purchasedCost: 30,
          unroutedShares: 0,
        },
      });
      expect(routed.lines[0].sourcing.shares).toEqual([
        expect.objectContaining({
          origin: 'CHECKOUT',
          state: 'issued',
          quantity: 4,
          plannedUnitCost: 7.5,
          plannedUnitPrice: 11.25,
          supplier: { id: seller.businessId, name: expect.any(String) },
        }),
      ]);

      // Staff cannot route by setting a status, and there is nothing left to send.
      await h.http
        .patch(`/platform/v1/orders/${order.id}/status`)
        .set(staff(h))
        .send({ status: 'ASSIGNED' })
        .expect(400);
      await h.http
        .post(`/platform/v1/orders/${order.id}/route`)
        .set(staff(h))
        .send({})
        .expect(409);

      // The supplier's purchase order: its own cost, its own SKU, where to deliver.
      const po = await purchaseOrderFor(h, sellerToken, order.id);
      expect(po).toMatchObject({
        customer: 'Propanet',
        status: 'ISSUED',
        subtotal: 30,
        availableActions: ['CONFIRMED', 'DECLINED'],
      });
      expect(po.lines[0]).toMatchObject({
        productId: product.offerId,
        sku: product.offerSku,
        unitCost: 7.5,
        quantity: 4,
      });
      expect(po.shippingAddress).toMatchObject({ line1: '1 Harbour Road' });
      for (const leak of [buyer.businessId, order.id]) {
        expect(text(po)).not.toContain(leak);
      }
      // Propanet's selling price, and the buyer's totals, are nowhere on it.
      expect(numbersIn(po)).not.toContain(11.25);
      expect(numbersIn(po)).not.toContain(45);

      // Neither party reaches the other's document.
      await h.http
        .get(`/api/v1/orders/${order.id}`)
        .set(bearer(sellerToken))
        .expect(404);
      await h.http
        .get(`/api/v1/purchase-orders/${po.id}`)
        .set(bearer(buyerToken))
        .expect(403);
      const both = await provision(h, { canBuy: true, canSell: true });
      const bothToken = (await signIn(h, both)).accessToken;
      await h.http
        .get(`/api/v1/purchase-orders/${po.id}`)
        .set(bearer(bothToken))
        .expect(404);
    });

    it('runs fulfilment, commits stock once, raises the payable, and keeps supplier words off the buyer timeline', async () => {
      const product = await catalogProduct(h, sellerToken, {
        cost: 5,
        price: 8,
        stock: 10,
      });
      const order = await checkoutOne(h, buyerToken, product.id, 4);
      await route(h, order.id, seller.businessId);
      const po = await purchaseOrderFor(h, sellerToken, order.id);

      // Two confirmations at once: exactly one wins, stock moves exactly once.
      const confirms = await Promise.all([
        movePo(po.id, 'CONFIRMED'),
        movePo(po.id, 'CONFIRMED'),
      ]);
      expect(confirms.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await offerStock(product.offerId)).toBe(6);
      expect((await buyerOrder(order.id)).status).toBe('CONFIRMED');

      // The catalogue's availability followed the committed stock.
      const shown = await h.http
        .get(`/api/v1/catalog/${product.id}`)
        .set(bearer(buyerToken))
        .expect(200);
      expect(shown.body.stock).toBe(6);

      await movePo(po.id, 'PACKED', {
        note: 'Packed by Rahul at Acme Foods, bay 4',
      }).expect(200);
      await movePo(po.id, 'OUT_FOR_DELIVERY').expect(200);
      await movePo(po.id, 'DELIVERED').expect(200);

      const delivered = await buyerOrder(order.id);
      expect(delivered.status).toBe('DELIVERED');
      expect(delivered.events.map((e: { status: string }) => e.status)).toEqual(
        [
          'SUBMITTED',
          'ASSIGNED',
          'CONFIRMED',
          'PACKED',
          'OUT_FOR_DELIVERY',
          'DELIVERED',
        ],
      );
      expect(text(delivered.events).toLowerCase()).not.toContain('acme');

      // The supplier's own timeline keeps its note.
      const poAfter = await purchaseOrderFor(h, sellerToken, order.id);
      expect(text(poAfter.events)).toContain('bay 4');
      expect(poAfter.payable).toMatchObject({
        status: 'OPEN',
        amount: poAfter.total,
        amountPaid: 0,
      });

      // Terminal, for staff too.
      await h.http
        .patch(`/platform/v1/orders/${order.id}/status`)
        .set(staff(h))
        .send({ status: 'CANCELLED', reason: 'x' })
        .expect(403);
      expect(await offerStock(product.offerId)).toBe(6);
    });

    it('refuses to confirm more than the supplier has', async () => {
      const product = await catalogProduct(h, sellerToken, { stock: 5 });
      const first = await checkoutOne(h, buyerToken, product.id, 4);
      const second = await checkoutOne(h, buyerToken, product.id, 1);
      // Stock moved underneath the second order after checkout.
      await h.http
        .patch(`/api/v1/products/${product.offerId}`)
        .set(bearer(sellerToken))
        .send({ stock: 4 })
        .expect(200);
      await route(h, first.id, seller.businessId);
      await route(h, second.id, seller.businessId);
      const poA = await purchaseOrderFor(h, sellerToken, first.id);
      const poB = await purchaseOrderFor(h, sellerToken, second.id);

      await movePo(poA.id, 'CONFIRMED').expect(200);
      const short = await movePo(poB.id, 'CONFIRMED').expect(409);
      expect(short.body.message).toMatch(/Not enough stock/);
      expect(await offerStock(product.offerId)).toBe(0);
      expect((await buyerOrder(second.id)).status).toBe('ASSIGNED');
    });

    it('confirms purchase orders sharing offers concurrently without deadlocking', async () => {
      const p1 = await catalogProduct(h, sellerToken, { stock: 1_000 });
      const p2 = await catalogProduct(h, sellerToken, { stock: 1_000 });
      const pairs: string[][] = [];
      for (let round = 0; round < 4; round++) {
        const poIds: string[] = [];
        for (const [first, second] of [
          [p1, p2],
          [p2, p1],
        ]) {
          for (const product of [first, second]) {
            await h.http
              .put(`/api/v1/procurement/cart/items/${product.id}`)
              .set(bearer(buyerToken))
              .send({ quantity: 1 })
              .expect(200);
          }
          const placed = await h.http
            .post('/api/v1/orders/checkout')
            .set(bearer(buyerToken))
            .send({})
            .expect(201);
          // Both products come from one supplier, so the basket is one order.
          expect(placed.body.orders).toHaveLength(1);
          const orderId = placed.body.orders[0].id;
          await route(h, orderId, seller.businessId);
          poIds.push((await purchaseOrderFor(h, sellerToken, orderId)).id);
        }
        pairs.push(poIds);
      }
      for (const [a, b] of pairs) {
        const confirmed = await Promise.all([
          movePo(a, 'CONFIRMED'),
          movePo(b, 'CONFIRMED'),
        ]);
        expect(confirmed.map((r) => r.status)).toEqual([200, 200]);
      }
      expect(await offerStock(p1.offerId)).toBe(1_000 - 8);
      expect(await offerStock(p2.offerId)).toBe(1_000 - 8);
    });

    it('keeps the two documents consistent when a buyer cancels as the supplier confirms', async () => {
      for (let round = 0; round < 3; round++) {
        const product = await catalogProduct(h, sellerToken, { stock: 10 });
        const order = await checkoutOne(h, buyerToken, product.id, 2);
        await route(h, order.id, seller.businessId);
        const po = await purchaseOrderFor(h, sellerToken, order.id);

        const [cancel, confirm] = await Promise.all([
          h.http
            .patch(`/api/v1/orders/${order.id}/status`)
            .set(bearer(buyerToken))
            .send({ status: 'CANCELLED', reason: 'Changed our mind' }),
          movePo(po.id, 'CONFIRMED'),
        ]);
        expect([cancel.status, confirm.status].sort()).toEqual([200, 409]);

        const orderNow = (await buyerOrder(order.id)).status;
        const poNow = (
          await h.http
            .get(`/api/v1/purchase-orders/${po.id}`)
            .set(bearer(sellerToken))
            .expect(200)
        ).body;
        if (cancel.status === 200) {
          expect([orderNow, poNow.status]).toEqual(['CANCELLED', 'CANCELLED']);
          expect(await offerStock(product.offerId)).toBe(10);
          // The supplier learns only that the order was cancelled — not the
          // buyer's own reason.
          expect(text(poNow)).not.toContain('Changed our mind');
        } else {
          expect([orderNow, poNow.status]).toEqual(['CONFIRMED', 'CONFIRMED']);
          expect(await offerStock(product.offerId)).toBe(8);
        }
      }
    });

    it('lets a supplier decline, back into the routing queue, and Propanet re-route at an agreed cost', async () => {
      const other = await provision(h, { canBuy: false, canSell: true });
      const product = await catalogProduct(h, sellerToken, {
        cost: 6,
        price: 9,
      });
      const order = await checkoutOne(h, buyerToken, product.id, 3);
      await route(h, order.id, seller.businessId);
      const po = await purchaseOrderFor(h, sellerToken, order.id);

      await movePo(po.id, 'DECLINED').expect(400); // a reason is required
      await movePo(po.id, 'CANCELLED', { reason: 'x' }).expect(400);
      await movePo(po.id, 'DECLINED', {
        reason: 'Line down for a week',
      }).expect(200);
      expect((await buyerOrder(order.id)).status).toBe('SUBMITTED');

      // The declined share leaves the plan; its units have no supplier now.
      const declined = await staffOrder(h, order.id);
      expect(declined.sourcing.state).toBe('NEEDS_PLAN');
      expect(declined.lines[0].sourcing).toMatchObject({
        unallocatedQuantity: 3,
        shares: [],
        history: expect.arrayContaining([
          expect.objectContaining({
            status: 'SUPERSEDED',
            supersededReason: 'Declined by the supplier',
            purchaseOrder: expect.objectContaining({ status: 'DECLINED' }),
          }),
        ]),
      });
      const lineId = declined.lines[0].id;

      // The other supplier has no offer for it: sourcing it there needs a cost…
      await h.http
        .put(`/platform/v1/orders/${order.id}/lines/${lineId}/sourcing`)
        .set(staff(h))
        .send({
          shares: [{ supplierBusinessId: other.businessId, quantity: 3 }],
        })
        .expect(400);
      // …and accepts one Propanet agreed with it by phone.
      const rerouted = await route(h, order.id, other.businessId, {
        lineCosts: [{ orderLineId: lineId, unitCost: 6.5 }],
      });
      expect(rerouted.status).toBe('ASSIGNED');
      expect(rerouted.purchaseOrders[0]).toMatchObject({
        status: 'ISSUED',
        subtotal: 19.5,
        supplier: { id: other.businessId },
      });
      expect(rerouted.purchaseOrders[1]).toMatchObject({ status: 'DECLINED' });

      // The buyer's order never changed price.
      const shown = await buyerOrder(order.id);
      expect(shown.subtotal).toBe(27);
      expect(shown.lines[0].unitPrice).toBe(9);
    });

    it('routes once, at checkout, to the cheapest offer, and re-routes only on purpose', async () => {
      const other = await provision(h, { canBuy: false, canSell: true });
      const otherToken = (await signIn(h, other)).accessToken;
      const product = await catalogProduct(h, sellerToken, {
        cost: 4,
        price: 6,
      });
      const alternative = await offer(h, otherToken, { price: 3.5 });
      await h.http
        .post(`/platform/v1/catalog/${product.id}/offers`)
        .set(staff(h))
        .send({ offerId: alternative.id })
        .expect(201);
      const order = await checkoutOne(h, buyerToken, product.id, 2);

      // The cheaper offer got the purchase order at checkout.
      const routed = await staffOrder(h, order.id);
      expect(routed.purchaseOrders).toHaveLength(1);
      const winner = other.businessId;
      const loser = seller.businessId;
      expect(routed.supplierBusinesses).toEqual([
        expect.objectContaining({ id: winner }),
      ]);
      // Two staff sending at once both find nothing to send.
      const both = await Promise.all(
        [1, 2].map(() =>
          h.http
            .post(`/platform/v1/orders/${order.id}/route`)
            .set(staff(h))
            .send({}),
        ),
      );
      expect(both.map((r) => r.status)).toEqual([409, 409]);
      const eventsBefore = (await buyerOrder(order.id)).events.length;

      // Re-routing is re-planning the line: it withdraws the unconfirmed purchase
      // order and moves the work — never the buyer's order.
      const moved = await route(h, order.id, loser);
      expect(moved.supplierBusinesses).toEqual([
        expect.objectContaining({ id: loser }),
      ]);
      expect(moved.purchaseOrders[1]).toMatchObject({
        status: 'CANCELLED',
        closeReason: 'Withdrawn by Propanet',
      });
      const shown = await buyerOrder(order.id);
      expect(shown.status).toBe('ASSIGNED');
      expect(shown.events).toHaveLength(eventsBefore);
      expect(shown.subtotal).toBe(12);
    });

    it('keeps an order exactly as agreed when everything behind it changes', async () => {
      const product = await catalogProduct(h, sellerToken, {
        cost: 10,
        price: 14,
        name: 'Premium A4 Copy Paper',
      });
      const order = await checkoutOne(h, buyerToken, product.id, 2);
      await route(h, order.id, seller.businessId);
      const po = await purchaseOrderFor(h, sellerToken, order.id);
      await movePo(po.id, 'CONFIRMED').expect(200);
      const invoice = await h.http
        .post('/platform/v1/invoices')
        .set(staff(h))
        .send({ orderId: order.id })
        .expect(201);

      // The supplier reprices its offer (it cannot rename it: what the goods are is
      // the catalogue's), then withdraws it; Propanet reprices and renames its product.
      await h.http
        .patch(`/api/v1/products/${product.offerId}`)
        .set(bearer(sellerToken))
        .send({ name: 'Renamed by supplier' })
        .expect(400);
      await h.http
        .patch(`/api/v1/products/${product.offerId}`)
        .set(bearer(sellerToken))
        .send({ price: 12 })
        .expect(200);
      await h.http
        .patch(`/api/v1/products/${product.offerId}/listing`)
        .set(bearer(sellerToken))
        .send({ published: false })
        .expect(200);
      await h.http
        .put(`/platform/v1/catalog/${product.id}/pricing`)
        .set(staff(h))
        .send({ method: 'MANUAL', value: 20 })
        .expect(200);
      await h.http
        .patch(`/platform/v1/catalog/${product.id}`)
        .set(staff(h))
        .send({ name: 'Renamed by Propanet' })
        .expect(200);

      const orderNow = await buyerOrder(order.id);
      expect(orderNow.lines[0]).toMatchObject({
        name: 'Premium A4 Copy Paper',
        sku: product.sku,
        unitPrice: 14,
      });
      expect(orderNow.subtotal).toBe(28);

      const poNow = await purchaseOrderFor(h, sellerToken, order.id);
      expect(poNow.lines[0]).toMatchObject({
        unitCost: 10,
        sku: product.offerSku,
      });
      expect(poNow.lines[0].name).not.toBe('Renamed by supplier');
      expect(poNow.subtotal).toBe(20);

      const invoiceNow = await h.http
        .get(`/api/v1/invoices/${invoice.body.id}`)
        .set(bearer(buyerToken))
        .expect(200);
      expect(invoiceNow.body.total).toBe(orderNow.total);
      expect(invoiceNow.body.order.lines[0].unitPrice).toBe(14);

      // New sales use the new price.
      const shown = await h.http
        .get(`/api/v1/catalog/${product.id}`)
        .set(bearer(buyerToken))
        .expect(200);
      expect(shown.body).toMatchObject({
        price: 20,
        name: 'Renamed by Propanet',
      });
    });

    it('lets staff cancel after confirmation, releasing the committed stock', async () => {
      const product = await catalogProduct(h, sellerToken, { stock: 10 });
      const order = await checkoutOne(h, buyerToken, product.id, 3);
      await route(h, order.id, seller.businessId);
      const po = await purchaseOrderFor(h, sellerToken, order.id);
      await movePo(po.id, 'CONFIRMED').expect(200);
      expect(await offerStock(product.offerId)).toBe(7);

      // The buyer can no longer cancel alone…
      await h.http
        .patch(`/api/v1/orders/${order.id}/status`)
        .set(bearer(buyerToken))
        .send({ status: 'CANCELLED', reason: 'Too late' })
        .expect(403);
      // …Propanet can.
      await h.http
        .patch(`/platform/v1/orders/${order.id}/status`)
        .set(staff(h))
        .send({ status: 'CANCELLED', reason: 'Customer called support' })
        .expect(200);
      expect(await offerStock(product.offerId)).toBe(10);
      expect(
        await purchaseOrderFor(h, sellerToken, order.id).catch(() => null),
      ).toBeNull();
    });
  });

  describe('what the caller may do', () => {
    it("offers only the moves this person's permissions allow", async () => {
      const product = await catalogProduct(h, sellerToken);
      const order = await checkoutOne(h, buyerToken, product.id, 1);
      await route(h, order.id, seller.businessId);
      const po = await purchaseOrderFor(h, sellerToken, order.id);
      expect(po.availableActions).toEqual(['CONFIRMED', 'DECLINED']);

      const member = await addUser(h, seller.businessId, 'Staff');
      const memberToken = (await signIn(h, member)).accessToken;
      const asStaffMember = await h.http
        .get(`/api/v1/purchase-orders/${po.id}`)
        .set(bearer(memberToken))
        .expect(200);
      expect(asStaffMember.body.availableActions).toEqual([]);
      await movePo(po.id, 'CONFIRMED', {}, memberToken).expect(403);

      const list = await h.http
        .get('/api/v1/purchase-orders')
        .query({ search: po.reference })
        .set(bearer(memberToken))
        .expect(200);
      expect(list.body.data[0]).toMatchObject({
        id: po.id,
        lineCount: 1,
        availableActions: [],
      });
      expect(list.body.data[0]).not.toHaveProperty('lines');
    });

    it('lets a buyer with order.cancel (not order.fulfil) cancel, and nobody else in', async () => {
      const product = await catalogProduct(h, sellerToken);
      const order = await checkoutOne(h, buyerToken, product.id, 1);

      const pm = await addUser(h, buyer.businessId, 'Procurement Manager');
      const pmToken = (await signIn(h, pm)).accessToken;
      const outsider = await provision(h);
      const outsiderToken = (await signIn(h, outsider)).accessToken;

      await h.http
        .get(`/api/v1/orders/${order.id}`)
        .set(bearer(outsiderToken))
        .expect(404);
      await h.http
        .patch(`/api/v1/orders/${order.id}/status`)
        .set(bearer(outsiderToken))
        .send({ status: 'CANCELLED', reason: 'x' })
        .expect(404);
      await h.http
        .patch(`/api/v1/orders/${order.id}/status`)
        .set(bearer(pmToken))
        .send({ status: 'CANCELLED' })
        .expect(400);
      const cancelled = await h.http
        .patch(`/api/v1/orders/${order.id}/status`)
        .set(bearer(pmToken))
        .send({ status: 'CANCELLED', reason: 'Ordered by mistake' })
        .expect(200);
      expect(cancelled.body.availableActions).toEqual([]);
    });

    it('names the basket lines that stopped a checkout', async () => {
      const product = await catalogProduct(h, sellerToken);
      await h.http
        .put(`/api/v1/procurement/cart/items/${product.id}`)
        .set(bearer(buyerToken))
        .send({ quantity: 1 })
        .expect(200);
      await h.http
        .patch(`/platform/v1/catalog/${product.id}`)
        .set(staff(h))
        .send({ status: 'DRAFT' })
        .expect(200);

      const refused = await h.http
        .post('/api/v1/orders/checkout')
        .set(bearer(buyerToken))
        .send({})
        .expect(409);
      expect(refused.body.details).toEqual({ productIds: [product.id] });
      await h.http
        .delete('/api/v1/procurement/cart')
        .set(bearer(buyerToken))
        .expect(200);
    });

    it('refuses a page too deep to serve instead of scanning to it', async () => {
      const res = await h.http
        .get('/api/v1/catalog')
        .query({ page: 10_000_000 })
        .set(bearer(buyerToken))
        .expect(400);
      expect(res.body.message).toMatch(/too far/);
    });

    it('has no supplier view of the buyer order list any more', async () => {
      await h.http
        .get('/api/v1/orders')
        .query({ role: 'supplier' })
        .set(bearer(buyerToken))
        .expect(400);
    });
  });
});
