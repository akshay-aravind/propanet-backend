import { OrderStatus, PurchaseOrderStatus } from '@prisma/client';
import {
  ORDER_STEP_OF,
  canTransitionPurchaseOrder,
  commitsStock,
  isActivePurchaseOrder,
  needsReason,
  releasesStock,
  requestablePurchaseOrderMoves,
} from './purchase-order-lifecycle';
import { canTransition } from '../orders/order-lifecycle';

const S = PurchaseOrderStatus;

describe('purchase-order lifecycle (the supplier side of a sale)', () => {
  it('walks the supplier through fulfilment', () => {
    const path: [PurchaseOrderStatus, PurchaseOrderStatus][] = [
      [S.ISSUED, S.CONFIRMED],
      [S.CONFIRMED, S.PACKED],
      [S.PACKED, S.OUT_FOR_DELIVERY],
      [S.OUT_FOR_DELIVERY, S.DELIVERED],
    ];
    for (const [from, to] of path) {
      expect(canTransitionPurchaseOrder(from, to, 'supplier')).toBe(true);
      expect(canTransitionPurchaseOrder(from, to, 'platform')).toBe(true);
    }
  });

  it('lets only the supplier decline, and only before confirming', () => {
    expect(canTransitionPurchaseOrder(S.ISSUED, S.DECLINED, 'supplier')).toBe(
      true,
    );
    expect(canTransitionPurchaseOrder(S.ISSUED, S.DECLINED, 'platform')).toBe(
      false,
    );
    expect(
      canTransitionPurchaseOrder(S.CONFIRMED, S.DECLINED, 'supplier'),
    ).toBe(false);
    expect(needsReason(S.DECLINED)).toBe(true);
  });

  it('lets only Propanet cancel, and never offers it as a button', () => {
    for (const from of [S.ISSUED, S.CONFIRMED, S.PACKED, S.OUT_FOR_DELIVERY]) {
      expect(canTransitionPurchaseOrder(from, S.CANCELLED, 'platform')).toBe(
        true,
      );
      expect(canTransitionPurchaseOrder(from, S.CANCELLED, 'supplier')).toBe(
        false,
      );
      expect(requestablePurchaseOrderMoves(from, 'platform')).not.toContain(
        S.CANCELLED,
      );
    }
  });

  it('refuses to skip steps or leave a closed purchase order', () => {
    expect(canTransitionPurchaseOrder(S.ISSUED, S.PACKED, 'supplier')).toBe(
      false,
    );
    for (const closed of [S.DELIVERED, S.DECLINED, S.CANCELLED]) {
      expect(requestablePurchaseOrderMoves(closed, 'supplier')).toEqual([]);
      expect(requestablePurchaseOrderMoves(closed, 'platform')).toEqual([]);
    }
  });

  it('commits stock on confirmation and gives it back only if it was taken', () => {
    expect(commitsStock(S.CONFIRMED)).toBe(true);
    expect(commitsStock(S.ISSUED)).toBe(false);
    expect(releasesStock(S.CONFIRMED, S.CANCELLED)).toBe(true);
    expect(releasesStock(S.OUT_FOR_DELIVERY, S.CANCELLED)).toBe(true);
    // Never confirmed → nothing was taken; returning it would invent inventory.
    expect(releasesStock(S.ISSUED, S.CANCELLED)).toBe(false);
    expect(releasesStock(S.CONFIRMED, S.PACKED)).toBe(false);
  });

  it('counts declined and cancelled purchase orders as closed', () => {
    expect(isActivePurchaseOrder(S.ISSUED)).toBe(true);
    expect(isActivePurchaseOrder(S.DELIVERED)).toBe(true);
    expect(isActivePurchaseOrder(S.DECLINED)).toBe(false);
    expect(isActivePurchaseOrder(S.CANCELLED)).toBe(false);
  });

  /**
   * Every purchase-order move that is carried to the buyer's order must be a move
   * the ORDER lifecycle allows Propanet to make from where the order will be. If the
   * two tables drift, a supplier's confirmation would fail on the order side.
   */
  it('maps every live purchase order to a step the order lifecycle reaches', () => {
    // Each step must be reachable from the one before it, so an order following
    // its slowest purchase order never needs a move the order lifecycle refuses.
    const path = [
      OrderStatus.SUBMITTED,
      ...Object.values(ORDER_STEP_OF),
    ] as OrderStatus[];
    for (let i = 1; i < path.length; i++) {
      expect(canTransition(path[i - 1], path[i], 'platform')).toBe(true);
    }
    // A share sent back to routing returns the order there.
    expect(
      canTransition(OrderStatus.ASSIGNED, OrderStatus.SUBMITTED, 'platform'),
    ).toBe(true);
    expect(ORDER_STEP_OF[S.DECLINED]).toBeUndefined();
    expect(ORDER_STEP_OF[S.CANCELLED]).toBeUndefined();
  });
});
