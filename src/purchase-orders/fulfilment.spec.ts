import { OrderStatus, PurchaseOrderStatus as PO } from '@prisma/client';
import { targetStatus } from './fulfilment.service';
import { sourcingState } from './order-sourcing.service';

const order = (
  status: OrderStatus,
  purchaseOrders: {
    status: PO;
    lines: { orderLineId: string; quantity: number }[];
  }[],
) => ({
  status,
  // Line A: 150 units; line B: 20.
  lines: [
    { id: 'A', quantity: 150 },
    { id: 'B', quantity: 20 },
  ],
  purchaseOrders,
});

describe('targetStatus — an order follows ALL of its purchase orders', () => {
  const split = (first: PO, second: PO) => [
    // Supplier 1 supplies 100 of A and all of B; supplier 2 the other 50 of A.
    {
      status: first,
      lines: [
        { orderLineId: 'A', quantity: 100 },
        { orderLineId: 'B', quantity: 20 },
      ],
    },
    { status: second, lines: [{ orderLineId: 'A', quantity: 50 }] },
  ];

  it('stays in routing until every unit of every line is on a live purchase order', () => {
    expect(targetStatus(order(OrderStatus.SUBMITTED, []))).toBe(
      OrderStatus.SUBMITTED,
    );
    // Only supplier 1 routed: 50 of A are on no purchase order.
    expect(
      targetStatus(
        order(OrderStatus.SUBMITTED, [split(PO.ISSUED, PO.ISSUED)[0]]),
      ),
    ).toBe(OrderStatus.SUBMITTED);
    expect(
      targetStatus(order(OrderStatus.SUBMITTED, split(PO.ISSUED, PO.ISSUED))),
    ).toBe(OrderStatus.ASSIGNED);
  });

  it('is confirmed only once every supplier has confirmed', () => {
    expect(
      targetStatus(order(OrderStatus.ASSIGNED, split(PO.CONFIRMED, PO.ISSUED))),
    ).toBe(OrderStatus.ASSIGNED);
    expect(
      targetStatus(
        order(OrderStatus.ASSIGNED, split(PO.CONFIRMED, PO.CONFIRMED)),
      ),
    ).toBe(OrderStatus.CONFIRMED);
  });

  it('moves at the pace of the slowest purchase order', () => {
    expect(
      targetStatus(
        order(OrderStatus.CONFIRMED, split(PO.OUT_FOR_DELIVERY, PO.PACKED)),
      ),
    ).toBe(OrderStatus.PACKED);
    expect(
      targetStatus(
        order(OrderStatus.PACKED, split(PO.DELIVERED, PO.DELIVERED)),
      ),
    ).toBe(OrderStatus.DELIVERED);
  });

  it('goes back to routing when a supplier declines its share', () => {
    expect(
      targetStatus(order(OrderStatus.ASSIGNED, split(PO.ISSUED, PO.DECLINED))),
    ).toBe(OrderStatus.SUBMITTED);
    // Re-routed: the declined share is on a new purchase order.
    expect(
      targetStatus(
        order(OrderStatus.SUBMITTED, [
          ...split(PO.CONFIRMED, PO.DECLINED),
          { status: PO.ISSUED, lines: [{ orderLineId: 'A', quantity: 50 }] },
        ]),
      ),
    ).toBe(OrderStatus.ASSIGNED);
  });

  it('keeps a re-route off the buyer timeline, but not a share left with no supplier', () => {
    // Propanet withdrew supplier 2's purchase order and re-planned its 50 units:
    // planned, not yet re-issued. The order stays with its suppliers…
    const withdrawn = split(PO.ISSUED, PO.CANCELLED);
    const replanned = [{ orderLineId: 'A', quantity: 50 }];
    expect(
      targetStatus({
        ...order(OrderStatus.ASSIGNED, withdrawn),
        unroutedShares: replanned,
      }),
    ).toBe(OrderStatus.ASSIGNED);
    // …even when the other supplier confirms meanwhile.
    expect(
      targetStatus({
        ...order(OrderStatus.ASSIGNED, split(PO.CONFIRMED, PO.CANCELLED)),
        unroutedShares: replanned,
      }),
    ).toBe(OrderStatus.ASSIGNED);
    // An order still being sourced at checkout stays in routing.
    expect(
      targetStatus({
        ...order(OrderStatus.SUBMITTED, []),
        unroutedShares: [
          { orderLineId: 'A', quantity: 150 },
          { orderLineId: 'B', quantity: 20 },
        ],
      }),
    ).toBe(OrderStatus.SUBMITTED);
    // The only purchase order withdrawn, its units re-planned: still with Propanet's
    // suppliers as far as the buyer is concerned.
    expect(
      targetStatus({
        ...order(OrderStatus.ASSIGNED, [
          {
            status: PO.CANCELLED,
            lines: [
              { orderLineId: 'A', quantity: 150 },
              { orderLineId: 'B', quantity: 20 },
            ],
          },
        ]),
        unroutedShares: [
          { orderLineId: 'A', quantity: 150 },
          { orderLineId: 'B', quantity: 20 },
        ],
      }),
    ).toBe(OrderStatus.ASSIGNED);
    // Nothing planned for the withdrawn units: back to routing.
    expect(targetStatus(order(OrderStatus.ASSIGNED, withdrawn))).toBe(
      OrderStatus.SUBMITTED,
    );
  });

  it('reads a one-supplier order (and every order from before splitting) as before', () => {
    const whole = [
      {
        status: PO.PACKED,
        lines: [
          { orderLineId: 'A', quantity: 150 },
          { orderLineId: 'B', quantity: 20 },
        ],
      },
    ];
    expect(targetStatus(order(OrderStatus.CONFIRMED, whole))).toBe(
      OrderStatus.PACKED,
    );
  });
});

describe('sourcingState — the one thing staff need to do next', () => {
  const base = {
    status: OrderStatus.SUBMITTED,
    unallocated: false,
    unrouted: true,
    planned: true,
  };

  it('asks for suppliers, then for the unsent shares to go out', () => {
    expect(sourcingState({ ...base, planned: false })).toBe('NEEDS_PLAN');
    expect(sourcingState({ ...base, unallocated: true })).toBe('NEEDS_PLAN');
    expect(sourcingState(base)).toBe('READY_TO_ROUTE');
  });

  it('keeps an order with its suppliers while a re-sourced share waits', () => {
    expect(
      sourcingState({ ...base, status: OrderStatus.ASSIGNED, unrouted: true }),
    ).toBe('READY_TO_ROUTE');
    expect(
      sourcingState({ ...base, status: OrderStatus.ASSIGNED, unrouted: false }),
    ).toBe('ROUTED');
  });

  it('is done with sourcing once the order is with its suppliers, or closed', () => {
    expect(sourcingState({ ...base, status: OrderStatus.CONFIRMED })).toBe(
      'ROUTED',
    );
    expect(sourcingState({ ...base, status: OrderStatus.CANCELLED })).toBe(
      'CLOSED',
    );
    expect(sourcingState({ ...base, status: OrderStatus.DELIVERED })).toBe(
      'CLOSED',
    );
  });
});
