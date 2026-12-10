/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return */
/**
 * Multi-supplier sourcing, end to end against real RLS: one catalogue product, many
 * supplier offers, a quantity allocated cheapest first; the buyer priced share by
 * share at Propanet's stored prices and held to that price; the purchase orders sent
 * at checkout, one per supplier; a declined share re-sourced from the next offer at
 * once; and none of it leaking a supplier to the buyer or a buyer (or another
 * supplier) to a supplier.
 */
import {
  Harness,
  Provisioned,
  asTenantDb,
  bearer,
  bootHarness,
  numbersIn,
  offer,
  provision,
  signIn,
  staff,
  staffOrder,
  text,
  uniq,
} from './harness';

describe('Sourcing across suppliers (e2e)', () => {
  let h: Harness;
  let supplierA: Provisioned;
  let supplierB: Provisioned;
  let tokenA: string;
  let tokenB: string;
  let buyer: Provisioned;
  let buyerToken: string;

  beforeAll(async () => {
    h = await bootHarness();
    supplierA = await provision(h, {
      canBuy: false,
      canSell: true,
      name: `Supplier A ${uniq()}`,
      contactEmail: 'sales@supplier-a.example',
      contactPhone: '+971 4 555 0101',
    });
    supplierB = await provision(h, {
      canBuy: false,
      canSell: true,
      name: `Supplier B ${uniq()}`,
    });
    tokenA = (await signIn(h, supplierA)).accessToken;
    tokenB = (await signIn(h, supplierB)).accessToken;
    buyer = await provision(h, { canBuy: true, canSell: false });
    buyerToken = (await signIn(h, buyer)).accessToken;
  });

  afterAll(async () => {
    await h.close();
  });

  /**
   * A catalogue product supplied by A (100 at cost 10) and B (100 at cost 11),
   * priced at 20% markup: units from A sell at 12.00, units from B at 13.20.
   */
  async function twoSupplierProduct(
    opts: {
      stockA?: number;
      stockB?: number;
      costA?: number;
      costB?: number;
    } = {},
  ) {
    const category = `cat-${uniq()}`;
    const offerA = await offer(h, tokenA, {
      category,
      price: opts.costA ?? 10,
      stock: opts.stockA ?? 100,
    });
    const offerB = await offer(h, tokenB, {
      category,
      price: opts.costB ?? 11,
      stock: opts.stockB ?? 100,
    });
    const created = await h.http
      .post('/platform/v1/catalog')
      .set(staff(h))
      .send({
        name: `Cola 500ml ${uniq()}`,
        category,
        offerId: offerA.id,
        pricing: { method: 'MARKUP_PERCENT', value: 20 },
        status: 'ACTIVE',
      })
      .expect(201);
    await h.http
      .post(`/platform/v1/catalog/${created.body.id}/offers`)
      .set(staff(h))
      .send({ offerId: offerB.id })
      .expect(201);
    return { id: created.body.id as string, offerA, offerB };
  }

  const priceFor = async (productId: string, quantity: number) =>
    (
      await h.http
        .get(`/api/v1/catalog/${productId}/price`)
        .query({ quantity })
        .set(bearer(buyerToken))
        .expect(200)
    ).body;

  async function checkout(items: { id: string; quantity: number }[]) {
    for (const item of items) {
      await h.http
        .put(`/api/v1/procurement/cart/items/${item.id}`)
        .set(bearer(buyerToken))
        .send({ quantity: item.quantity })
        .expect(200);
    }
    const res = await h.http
      .post('/api/v1/orders/checkout')
      .set(bearer(buyerToken))
      .send({})
      .expect(201);
    expect(res.body.orders).toHaveLength(1);
    return res.body.orders[0];
  }

  const buyerOrder = async (orderId: string, token = buyerToken) =>
    (
      await h.http
        .get(`/api/v1/orders/${orderId}`)
        .set(bearer(token))
        .expect(200)
    ).body;

  const routeOrder = (orderId: string) =>
    h.http.post(`/platform/v1/orders/${orderId}/route`).set(staff(h)).send({});

  describe('pricing a quantity', () => {
    it('uses the cheapest stock first and prices only the units each price covers', async () => {
      const product = await twoSupplierProduct();

      // Within the cheapest supplier's stock: its price, flat.
      expect(await priceFor(product.id, 50)).toMatchObject({
        requestedQuantity: 50,
        fulfilledQuantity: 50,
        remainingQuantity: 0,
        lineTotal: 600,
        unitPrice: 12,
        blended: false,
        startingUnitPrice: 12,
      });
      expect(await priceFor(product.id, 100)).toMatchObject({
        lineTotal: 1200,
        blended: false,
      });
      // One unit past it comes from the next supplier, at the next price — blended
      // into ONE price for all 101: 1,213.20 / 101 = 12.0119… → 12.01, × 101.
      const past = await priceFor(product.id, 101);
      expect(past).toMatchObject({
        unitPrice: 12.01,
        lineTotal: 1213.01,
        blended: true,
        startingUnitPrice: 12,
      });
      // 150: 100 × 12.00 + 50 × 13.20 = 1,860.00, one price of 12.40.
      const split = await priceFor(product.id, 150);
      expect(split).toMatchObject({
        availableQuantity: 200,
        unitPrice: 12.4,
        lineTotal: 1860,
        blended: true,
      });
      // The parts it was blended from are not sent to the buyer.
      expect(split).not.toHaveProperty('tiers');

      // Propanet's prices only: no supplier, offer, or cost anywhere in it.
      for (const leak of [
        supplierA.businessId,
        supplierB.businessId,
        product.offerA.id,
        product.offerB.id,
        product.offerA.sku,
      ]) {
        expect(text(split)).not.toContain(leak);
      }
      expect(numbersIn(split)).not.toContain(10);
      expect(numbersIn(split)).not.toContain(11);

      // The listed price is the first unit's price.
      const listed = await h.http
        .get(`/api/v1/catalog/${product.id}`)
        .set(bearer(buyerToken))
        .expect(200);
      expect(listed.body.price).toBe(12);

      // The basket prices each line the same way.
      const basket = await h.http
        .put(`/api/v1/procurement/cart/items/${product.id}`)
        .set(bearer(buyerToken))
        .send({ quantity: 150 })
        .expect(200);
      expect(basket.body.items[0]).toMatchObject({
        quantity: 150,
        inStock: true,
        lineTotal: 1860,
        pricing: { unitPrice: 12.4, lineTotal: 1860, blended: true },
      });
      expect(basket.body.totals.subtotal).toBe(1860);
      await h.http
        .delete('/api/v1/procurement/cart')
        .set(bearer(buyerToken))
        .expect(200);
    });

    it('says how many units cannot be supplied, and will not sell them', async () => {
      const product = await twoSupplierProduct({ stockA: 100, stockB: 100 });
      const short = await priceFor(product.id, 500);
      expect(short).toMatchObject({
        requestedQuantity: 500,
        availableQuantity: 200,
        fulfilledQuantity: 200,
        remainingQuantity: 300,
        lineTotal: 1200 + 1320,
      });

      await h.http
        .put(`/api/v1/procurement/cart/items/${product.id}`)
        .set(bearer(buyerToken))
        .send({ quantity: 500 })
        .expect(200);
      const refused = await h.http
        .post('/api/v1/orders/checkout')
        .set(bearer(buyerToken))
        .send({})
        .expect(409);
      expect(refused.body.details.productIds).toEqual([product.id]);
      await h.http
        .delete('/api/v1/procurement/cart')
        .set(bearer(buyerToken))
        .expect(200);
    });

    it('moves the next supplier up when the cheapest is withdrawn', async () => {
      const product = await twoSupplierProduct();
      expect((await priceFor(product.id, 50)).unitPrice).toBe(12);

      await h.http
        .patch(`/api/v1/products/${product.offerA.id}/listing`)
        .set(bearer(tokenA))
        .send({ published: false })
        .expect(200);

      expect((await priceFor(product.id, 50)).unitPrice).toBe(13.2);
      const listed = await h.http
        .get(`/api/v1/catalog/${product.id}`)
        .set(bearer(buyerToken))
        .expect(200);
      expect(listed.body.price).toBe(13.2);
    });

    it('breaks a tie on cost by staff preference, never by a dearer offer', async () => {
      const product = await twoSupplierProduct({ costA: 10, costB: 10 });
      // Equal cost and price: one tier either way — but the plan behind it is
      // deterministic, and the preferred offer goes first.
      await h.http
        .put(`/platform/v1/catalog/${product.id}/preferred-offer`)
        .set(staff(h))
        .send({ offerId: product.offerB.id })
        .expect(200);
      const preview = await h.http
        .get(`/platform/v1/catalog/${product.id}/allocation`)
        .query({ quantity: 120 })
        .set(staff(h))
        .expect(200);
      expect(
        preview.body.allocations.map(
          (a: { offerId: string; quantity: number }) => [a.offerId, a.quantity],
        ),
      ).toEqual([
        [product.offerB.id, 100],
        [product.offerA.id, 20],
      ]);
    });
  });

  describe('an order across suppliers', () => {
    it('places one order, plans each share, and shows staff the supplier side', async () => {
      const product = await twoSupplierProduct();
      const order = await checkout([{ id: product.id, quantity: 150 }]);

      // The buyer: one line at one blended price.
      expect(order).toMatchObject({ subtotal: 1860, seller: 'Propanet' });
      expect(order.lines[0]).toMatchObject({
        quantity: 150,
        unitPrice: 12.4,
        lineTotal: 1860,
        blended: true,
      });
      expect(order.lines[0]).not.toHaveProperty('priceBreakdown');
      for (const leak of [supplierA.businessId, supplierB.businessId]) {
        expect(text(order)).not.toContain(leak);
      }
      expect(numbersIn(order)).not.toContain(10);
      expect(numbersIn(order)).not.toContain(1550);

      // Staff: the plan, share by share, with the suppliers' contact details —
      // already on its purchase orders, sent at checkout.
      const detail = await staffOrder(h, order.id);
      expect(detail.sourcing).toMatchObject({
        state: 'ROUTED',
        costAtOrder: 1550,
        plannedCost: 1550,
        purchasedCost: 1550,
        unroutedShares: 0,
      });
      expect(detail.margin).toMatchObject({ markup: 310 });
      const shares = detail.lines[0].sourcing.shares;
      expect(
        shares.map(
          (s: {
            supplier: { id: string };
            quantity: number;
            plannedUnitCost: number;
            plannedUnitPrice: number;
          }) => [
            s.supplier.id,
            s.quantity,
            s.plannedUnitCost,
            s.plannedUnitPrice,
          ],
        ),
      ).toEqual([
        [supplierA.businessId, 100, 10, 12],
        [supplierB.businessId, 50, 11, 13.2],
      ]);
      expect(
        detail.lines[0].sourcing.offers.map(
          (o: { priority: number }) => o.priority,
        ),
      ).toEqual([1, 2]);
      expect(
        detail.suppliers.find(
          (s: { id: string }) => s.id === supplierA.businessId,
        ),
      ).toMatchObject({
        contactEmail: 'sales@supplier-a.example',
        contactPhone: '+971 4 555 0101',
        contactsVisible: true,
      });

      // Neither the buyer's nor a supplier's database context can read the plan or
      // Propanet's per-offer prices.
      for (const tenant of [buyer.businessId, supplierA.businessId]) {
        const [shareRows, priceRows] = await asTenantDb(
          h,
          tenant,
          async (tx) => [
            await tx.orderLineAllocation.findMany({
              where: { orderId: order.id },
            }),
            await tx.catalogOfferPrice.findMany({
              where: { catalogProductId: product.id },
            }),
          ],
        );
        expect(shareRows).toEqual([]);
        expect(priceRows).toEqual([]);
      }

      // Routed at checkout: one purchase order per supplier, each for its own share.
      const routed = detail;
      expect(routed.status).toBe('ASSIGNED');
      expect(routed.purchaseOrders).toHaveLength(2);
      // Nothing is left to send.
      await routeOrder(order.id).expect(409);

      const poOf = async (token: string) => {
        const list = await h.http
          .get('/api/v1/purchase-orders')
          .set(bearer(token))
          .expect(200);
        const mine = routed.purchaseOrders
          .map((po: { id: string }) => po.id)
          .filter((id: string) =>
            list.body.data.some((row: { id: string }) => row.id === id),
          );
        expect(mine).toHaveLength(1);
        return (
          await h.http
            .get(`/api/v1/purchase-orders/${mine[0]}`)
            .set(bearer(token))
            .expect(200)
        ).body;
      };
      const poA = await poOf(tokenA);
      const poB = await poOf(tokenB);
      expect(poA.lines).toEqual([
        expect.objectContaining({
          quantity: 100,
          unitCost: 10,
          productId: product.offerA.id,
        }),
      ]);
      expect(poB.lines).toEqual([
        expect.objectContaining({
          quantity: 50,
          unitCost: 11,
          productId: product.offerB.id,
        }),
      ]);
      // A supplier sees nothing of the buyer, Propanet's price, or the other supplier.
      for (const leak of [buyer.businessId, order.id, supplierB.businessId]) {
        expect(text(poA)).not.toContain(leak);
      }
      expect(numbersIn(poA)).not.toContain(12);
      expect(numbersIn(poA)).not.toContain(1860);
      await h.http
        .get(`/api/v1/purchase-orders/${poB.id}`)
        .set(bearer(tokenA))
        .expect(404);

      // The order is confirmed only when BOTH suppliers have confirmed.
      const confirm = (poId: string, token: string) =>
        h.http
          .patch(`/api/v1/purchase-orders/${poId}/status`)
          .set(bearer(token))
          .send({ status: 'CONFIRMED' });
      await confirm(poA.id, tokenA).expect(200);
      expect((await buyerOrder(order.id)).status).toBe('ASSIGNED');
      await confirm(poB.id, tokenB).expect(200);
      expect((await buyerOrder(order.id)).status).toBe('CONFIRMED');

      // Each supplier's stock moved by its own share.
      const stock = async (offerId: string, token: string) =>
        (
          await h.http
            .get(`/api/v1/products/${offerId}`)
            .set(bearer(token))
            .expect(200)
        ).body.stock;
      expect(await stock(product.offerA.id, tokenA)).toBe(0);
      expect(await stock(product.offerB.id, tokenB)).toBe(50);
    });

    it('sources each product in one basket on its own', async () => {
      const p1 = await twoSupplierProduct({ costA: 5, costB: 6 });
      const p2 = await twoSupplierProduct({ costA: 9, costB: 8 });
      const order = await checkout([
        { id: p1.id, quantity: 10 },
        { id: p2.id, quantity: 10 },
      ]);
      const detail = await staffOrder(h, order.id);
      const supplierOf = (productId: string) =>
        detail.lines
          .find(
            (l: { catalogProductId: string }) =>
              l.catalogProductId === productId,
          )
          .sourcing.shares.map(
            (s: { supplier: { id: string } }) => s.supplier.id,
          );
      // A is cheaper for the first product, B for the second.
      expect(supplierOf(p1.id)).toEqual([supplierA.businessId]);
      expect(supplierOf(p2.id)).toEqual([supplierB.businessId]);

      const routed = await staffOrder(h, order.id);
      expect(
        routed.purchaseOrders
          .map((po: { supplier: { id: string } }) => po.supplier.id)
          .sort(),
      ).toEqual([supplierA.businessId, supplierB.businessId].sort());
    });
  });

  describe('suppliers tied on price', () => {
    /** One supplier per side; both at cost 10, so both sell at 12.00. */
    const tied = (stock = 100) =>
      twoSupplierProduct({
        costA: 10,
        costB: 10,
        stockA: stock,
        stockB: stock,
      });

    const posOf = async (orderId: string) =>
      (await staffOrder(h, orderId)).purchaseOrders as {
        id: string;
        status: string;
        competitionId: string | null;
        supplier: { id: string };
      }[];

    const move = (
      poId: string,
      token: string,
      status: string,
      reason?: string,
    ) =>
      h.http
        .patch(`/api/v1/purchase-orders/${poId}/status`)
        .set(bearer(token))
        .send({ status, ...(reason ? { reason } : {}) });

    it('sends a share both could fill to both, and the first to confirm keeps it', async () => {
      const product = await tied();
      const order = await checkout([{ id: product.id, quantity: 40 }]);

      const pos = await posOf(order.id);
      expect(pos).toHaveLength(2);
      expect(new Set(pos.map((po) => po.competitionId)).size).toBe(1);
      expect(pos[0].competitionId).not.toBeNull();
      const poA = pos.find((po) => po.supplier.id === supplierA.businessId)!;
      const poB = pos.find((po) => po.supplier.id === supplierB.businessId)!;

      // Each supplier is told it is a race — never who else is in it.
      const seenByB = (
        await h.http
          .get(`/api/v1/purchase-orders/${poB.id}`)
          .set(bearer(tokenB))
          .expect(200)
      ).body;
      expect(seenByB).toMatchObject({ competing: true, status: 'ISSUED' });
      expect(text(seenByB)).not.toContain(supplierA.businessId);

      // B confirms first (it was not the supplier the plan named): it keeps the order.
      await move(poB.id, tokenB, 'CONFIRMED').expect(200);
      const lost = await move(poA.id, tokenA, 'CONFIRMED').expect(409);
      expect(lost.body.message).toMatch(
        /Another supplier confirmed this order first/,
      );

      const after = await staffOrder(h, order.id);
      expect(after.status).toBe('CONFIRMED');
      expect(
        after.purchaseOrders
          .map((po: { supplier: { id: string }; status: string }) => [
            po.supplier.id,
            po.status,
          ])
          .sort(),
      ).toEqual(
        [
          [supplierA.businessId, 'CANCELLED'],
          [supplierB.businessId, 'CONFIRMED'],
        ].sort(),
      );
      // The share moved to B; the plan A had is kept as history.
      expect(after.lines[0].sourcing.shares).toEqual([
        expect.objectContaining({
          supplier: expect.objectContaining({ id: supplierB.businessId }),
          quantity: 40,
          state: 'locked',
        }),
      ]);
      expect(after.sourcing.purchasedCost).toBe(400);

      // Only B's stock moved; the buyer's order did not change.
      const buyerView = await buyerOrder(order.id);
      expect(buyerView.subtotal).toBe(480);
      expect(text(buyerView)).not.toContain(supplierB.businessId);
    });

    it('keeps the race going when one declines, and cancels the rest when one confirms', async () => {
      const product = await tied();
      const order = await checkout([{ id: product.id, quantity: 30 }]);
      const pos = await posOf(order.id);
      const lead = (await staffOrder(h, order.id)).lines[0].sourcing.shares[0];
      const leadPo = pos.find((po) => po.supplier.id === lead.supplier.id)!;
      const otherPo = pos.find((po) => po.id !== leadPo.id)!;
      const tokenOf = (id: string) =>
        id === supplierA.businessId ? tokenA : tokenB;

      // The planned supplier declines: the other, already sent it, takes the share.
      await move(
        leadPo.id,
        tokenOf(leadPo.supplier.id),
        'DECLINED',
        'No stock today',
      ).expect(200);
      const mid = await staffOrder(h, order.id);
      expect(mid.status).toBe('ASSIGNED');
      expect(mid.lines[0].sourcing.shares).toEqual([
        expect.objectContaining({
          supplier: expect.objectContaining({ id: otherPo.supplier.id }),
          state: 'issued',
        }),
      ]);
      // No third purchase order was issued for it.
      expect(mid.purchaseOrders).toHaveLength(2);

      await move(otherPo.id, tokenOf(otherPo.supplier.id), 'CONFIRMED').expect(
        200,
      );
      expect((await buyerOrder(order.id)).status).toBe('CONFIRMED');
    });

    it('splits, without racing, a quantity neither tied supplier can fill alone', async () => {
      const product = await tied(100);
      const order = await checkout([{ id: product.id, quantity: 150 }]);
      const pos = await posOf(order.id);
      expect(pos).toHaveLength(2);
      expect(pos.every((po) => po.competitionId === null)).toBe(true);
      // Same price throughout, so the buyer's price is not blended.
      expect(order.lines[0]).toMatchObject({ unitPrice: 12, blended: false });
    });

    it('confirms only one of a race when staff mark the order confirmed', async () => {
      const product = await tied();
      const order = await checkout([{ id: product.id, quantity: 10 }]);
      await h.http
        .patch(`/platform/v1/orders/${order.id}/status`)
        .set(staff(h))
        .send({ status: 'CONFIRMED' })
        .expect(200);
      const statuses = (await posOf(order.id)).map((po) => po.status).sort();
      expect(statuses).toEqual(['CANCELLED', 'CONFIRMED']);
    });
  });

  describe('a fixed price', () => {
    it('keeps the order at its checkout price when a supplier changes its cost', async () => {
      const product = await twoSupplierProduct();
      const order = await checkout([{ id: product.id, quantity: 150 }]);

      // Supplier A puts its price up after the order was placed.
      await h.http
        .patch(`/api/v1/products/${product.offerA.id}`)
        .set(bearer(tokenA))
        .send({ price: 10.5 })
        .expect(200);

      // The buyer's order is exactly as placed…
      const asPlaced = await buyerOrder(order.id);
      expect(asPlaced.subtotal).toBe(1860);
      expect(asPlaced.lines[0].priceBreakdown).toEqual(
        order.lines[0].priceBreakdown,
      );
      // …and so is Propanet's purchase order to A: it was sent at checkout.
      const detail = await staffOrder(h, order.id);
      expect(detail.sourcing.purchasedCost).toBe(1550);

      // There is no price change to propose or accept any more.
      await h.http
        .post(`/platform/v1/orders/${order.id}/price-revisions`)
        .set(staff(h))
        .send({ reason: 'x', lines: [] })
        .expect(404);
      await h.http
        .post(`/api/v1/orders/${order.id}/price-revisions/x/accept`)
        .set(bearer(buyerToken))
        .expect(404);
    });

    it('sends a declined share to the next cheapest offer at once, and the buyer never sees it', async () => {
      const product = await twoSupplierProduct({ stockB: 200 });
      const order = await checkout([{ id: product.id, quantity: 150 }]);
      const before = await buyerOrder(order.id);
      const poA = (await staffOrder(h, order.id)).purchaseOrders.find(
        (po: { supplier: { id: string } }) =>
          po.supplier.id === supplierA.businessId,
      );

      await h.http
        .patch(`/api/v1/purchase-orders/${poA.id}/status`)
        .set(bearer(tokenA))
        .send({ status: 'DECLINED', reason: 'Out of stock' })
        .expect(200);

      // A's 100 units went to B straight away, at B's cost; nothing waits on staff.
      const after = await staffOrder(h, order.id);
      expect(after.status).toBe('ASSIGNED');
      expect(after.sourcing).toMatchObject({
        state: 'ROUTED',
        unallocatedQuantity: 0,
        purchasedCost: 1650,
      });
      expect(
        after.lines[0].sourcing.shares.map(
          (s: {
            supplier: { id: string };
            quantity: number;
            origin: string;
          }) => [s.supplier.id, s.quantity, s.origin],
        ),
      ).toEqual([
        [supplierB.businessId, 50, 'CHECKOUT'],
        [supplierB.businessId, 100, 'SYSTEM'],
      ]);

      // The buyer's order did not move, change price or gain a timeline entry.
      const shown = await buyerOrder(order.id);
      expect(shown.status).toBe('ASSIGNED');
      expect(shown.subtotal).toBe(1860);
      expect(shown.events).toHaveLength(before.events.length);
      expect(text(shown)).not.toContain('Out of stock');
    });

    it('leaves units no other offer covers for staff, back in routing', async () => {
      const product = await twoSupplierProduct({ stockB: 50 });
      const order = await checkout([{ id: product.id, quantity: 150 }]);
      const poA = (await staffOrder(h, order.id)).purchaseOrders.find(
        (po: { supplier: { id: string } }) =>
          po.supplier.id === supplierA.businessId,
      );
      await h.http
        .patch(`/api/v1/purchase-orders/${poA.id}/status`)
        .set(bearer(tokenA))
        .send({ status: 'DECLINED', reason: 'Out of stock' })
        .expect(200);

      // B covers 50 more of the 100; 50 have no supplier, so the order is in routing.
      const after = await staffOrder(h, order.id);
      expect(after.status).toBe('SUBMITTED');
      expect(after.sourcing).toMatchObject({
        state: 'NEEDS_PLAN',
        unallocatedQuantity: 50,
      });
      expect((await buyerOrder(order.id)).subtotal).toBe(1860);
    });
  });

  describe('stock under concurrency', () => {
    it('never commits more of an offer than it holds when two orders race for it', async () => {
      const product = await twoSupplierProduct({ stockA: 100 });
      const first = await checkout([{ id: product.id, quantity: 100 }]);
      const second = await checkout([{ id: product.id, quantity: 100 }]);

      // Both were planned against A's 100 units (pricing reserves nothing)…
      for (const order of [first, second]) {
        const detail = await staffOrder(h, order.id);
        expect(detail.lines[0].sourcing.shares).toEqual([
          expect.objectContaining({
            supplier: expect.objectContaining({ id: supplierA.businessId }),
            quantity: 100,
          }),
        ]);
      }
      const poIds = await Promise.all(
        [first, second].map(
          async (order) => (await staffOrder(h, order.id)).purchaseOrders[0].id,
        ),
      );

      // …and only one confirmation can take them.
      const results = await Promise.all(
        poIds.map((id) =>
          h.http
            .patch(`/api/v1/purchase-orders/${id}/status`)
            .set(bearer(tokenA))
            .send({ status: 'CONFIRMED' }),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const offerNow = await h.http
        .get(`/api/v1/products/${product.offerA.id}`)
        .set(bearer(tokenA))
        .expect(200);
      expect(offerNow.body.stock).toBe(0);
    });
  });

  describe('what each party may do', () => {
    it('keeps sourcing and routing to Propanet staff', async () => {
      const product = await twoSupplierProduct();
      const order = await checkout([{ id: product.id, quantity: 5 }]);

      for (const token of [buyerToken, tokenA]) {
        await h.http
          .post(`/platform/v1/orders/${order.id}/route`)
          .set(bearer(token))
          .send({})
          .expect(401);
        await h.http
          .get(`/platform/v1/orders/${order.id}`)
          .set(bearer(token))
          .expect(401);
      }
      // A supplier cannot read the buyer's order, nor decide on its price.
      await h.http
        .get(`/api/v1/orders/${order.id}`)
        .set(bearer(tokenA))
        .expect(404);
    });

    it('re-sources by hand only to whole lines, and sends the new shares at once', async () => {
      const product = await twoSupplierProduct();
      const order = await checkout([{ id: product.id, quantity: 150 }]);
      const detail = await staffOrder(h, order.id);
      const [shareA, shareB] = detail.lines[0].sourcing.shares;
      const lineId = detail.lines[0].id;

      // Hand-sourcing must add up to the line.
      await h.http
        .put(`/platform/v1/orders/${order.id}/lines/${lineId}/sourcing`)
        .set(staff(h))
        .send({ shares: [{ offerId: product.offerA.id, quantity: 100 }] })
        .expect(400);
      // Moving all 150 to B supersedes both checkout shares (kept as history).
      const moved = (
        await h.http
          .put(`/platform/v1/orders/${order.id}/lines/${lineId}/sourcing`)
          .set(staff(h))
          .send({ shares: [{ offerId: product.offerB.id, quantity: 150 }] })
          .expect(200)
      ).body;
      expect(moved.lines[0].sourcing.shares).toEqual([
        expect.objectContaining({
          quantity: 150,
          state: 'issued',
          warnings: ['SHORT_ON_STOCK'],
        }),
      ]);
      // Both checkout purchase orders were withdrawn; B got one for all 150.
      expect(
        moved.purchaseOrders.map((po: { status: string }) => po.status).sort(),
      ).toEqual(['CANCELLED', 'CANCELLED', 'ISSUED']);
      expect(
        moved.lines[0].sourcing.history.map((s: { id: string }) => s.id).sort(),
      ).toEqual([shareA.id, shareB.id].sort());
      // The order-time costs are still there, unchanged.
      expect(moved.sourcing.costAtOrder).toBe(1550);
    });
  });
});
