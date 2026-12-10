import { OrderStatus } from '@prisma/client';
import {
  allowedTransitions,
  canTransition,
  isTerminal,
  permissionForTransition,
} from './order-lifecycle';

describe('order lifecycle (the buyer order with Propanet)', () => {
  describe('canTransition', () => {
    it('walks the happy path — every fulfilment step is Propanet carrying the purchase order across', () => {
      const path: [OrderStatus, OrderStatus][] = [
        [OrderStatus.SUBMITTED, OrderStatus.ASSIGNED],
        [OrderStatus.ASSIGNED, OrderStatus.CONFIRMED],
        [OrderStatus.CONFIRMED, OrderStatus.PACKED],
        [OrderStatus.PACKED, OrderStatus.OUT_FOR_DELIVERY],
        [OrderStatus.OUT_FOR_DELIVERY, OrderStatus.DELIVERED],
      ];
      for (const [from, to] of path) {
        expect(canTransition(from, to, 'platform')).toBe(true);
        // The buyer never drives fulfilment, and no supplier is a party to this
        // document at all (the type does not admit one).
        expect(canTransition(from, to, 'buyer')).toBe(false);
      }
    });

    it('refuses to skip steps', () => {
      expect(
        canTransition(OrderStatus.SUBMITTED, OrderStatus.PACKED, 'platform'),
      ).toBe(false);
      expect(
        canTransition(OrderStatus.ASSIGNED, OrderStatus.DELIVERED, 'platform'),
      ).toBe(false);
    });

    it('reserves routing for Propanet — it decides who fulfils', () => {
      expect(
        canTransition(OrderStatus.SUBMITTED, OrderStatus.ASSIGNED, 'buyer'),
      ).toBe(false);
    });

    it('returns an unconfirmed order to routing when its supplier declines', () => {
      expect(
        canTransition(OrderStatus.ASSIGNED, OrderStatus.SUBMITTED, 'platform'),
      ).toBe(true);
      expect(
        canTransition(OrderStatus.ASSIGNED, OrderStatus.SUBMITTED, 'buyer'),
      ).toBe(false);
      // Once confirmed, stock is committed: re-routing is off the table.
      expect(
        canTransition(OrderStatus.CONFIRMED, OrderStatus.SUBMITTED, 'platform'),
      ).toBe(false);
    });

    it('lets the buyer cancel until a supplier has confirmed, and not after', () => {
      expect(
        canTransition(OrderStatus.SUBMITTED, OrderStatus.CANCELLED, 'buyer'),
      ).toBe(true);
      expect(
        canTransition(OrderStatus.ASSIGNED, OrderStatus.CANCELLED, 'buyer'),
      ).toBe(true);
      // Past CONFIRMED a supplier has committed stock: cancelling becomes a support
      // conversation rather than a button.
      expect(
        canTransition(OrderStatus.CONFIRMED, OrderStatus.CANCELLED, 'buyer'),
      ).toBe(false);
      expect(
        canTransition(OrderStatus.CONFIRMED, OrderStatus.CANCELLED, 'platform'),
      ).toBe(true);
    });

    it('treats delivered and cancelled as final for everyone', () => {
      for (const actor of ['buyer', 'platform'] as const) {
        expect(
          canTransition(OrderStatus.DELIVERED, OrderStatus.CANCELLED, actor),
        ).toBe(false);
        expect(
          canTransition(OrderStatus.CANCELLED, OrderStatus.SUBMITTED, actor),
        ).toBe(false);
      }
    });

    it('never reaches the legacy DRAFT state', () => {
      for (const actor of ['buyer', 'platform'] as const) {
        expect(allowedTransitions(OrderStatus.DRAFT, actor)).toEqual([]);
        for (const from of Object.values(OrderStatus)) {
          expect(canTransition(from, OrderStatus.DRAFT, actor)).toBe(false);
        }
      }
    });
  });

  describe('isTerminal', () => {
    it('identifies the end states', () => {
      expect(isTerminal(OrderStatus.DELIVERED)).toBe(true);
      expect(isTerminal(OrderStatus.CANCELLED)).toBe(true);
      expect(isTerminal(OrderStatus.SUBMITTED)).toBe(false);
      expect(isTerminal(OrderStatus.CONFIRMED)).toBe(false);
    });
  });

  describe('allowedTransitions', () => {
    it('offers the buyer only cancelling — it drives the buttons a client shows', () => {
      expect(allowedTransitions(OrderStatus.SUBMITTED, 'buyer')).toEqual([
        OrderStatus.CANCELLED,
      ]);
      expect(allowedTransitions(OrderStatus.ASSIGNED, 'buyer')).toEqual([
        OrderStatus.CANCELLED,
      ]);
      expect(allowedTransitions(OrderStatus.CONFIRMED, 'buyer')).toEqual([]);
    });

    it('is empty in a terminal state', () => {
      expect(allowedTransitions(OrderStatus.DELIVERED, 'platform')).toEqual([]);
    });
  });

  describe('permissionForTransition', () => {
    // Which PEOPLE of a party may request a move — separate from which PARTY may.
    it('asks for order.cancel to cancel, not order.fulfil', () => {
      expect(permissionForTransition(OrderStatus.CANCELLED)).toBe(
        'order.cancel',
      );
    });

    it('asks for order.fulfil for any fulfilment step', () => {
      for (const to of [
        OrderStatus.CONFIRMED,
        OrderStatus.PACKED,
        OrderStatus.OUT_FOR_DELIVERY,
        OrderStatus.DELIVERED,
      ]) {
        expect(permissionForTransition(to)).toBe('order.fulfil');
      }
    });
  });
});
