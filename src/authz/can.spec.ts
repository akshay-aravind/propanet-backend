import { can } from './can';
import { Grant } from './grant';

function grant(partial: Partial<Grant>): Grant {
  return {
    membershipId: 'm1',
    businessId: 'b1',
    permsVersion: 1,
    permissions: new Set<string>(),
    roleScopes: [],
    ...partial,
  };
}

describe('can()', () => {
  describe('layer 1 — RBAC gate', () => {
    it('allows when the permission is present', () => {
      const g = grant({ permissions: new Set(['product.create']) });
      expect(can(g, 'product.create')).toBe(true);
    });

    it('denies when the permission is absent', () => {
      const g = grant({ permissions: new Set(['product.read']) });
      expect(can(g, 'product.create')).toBe(false);
    });

    it('denies on an empty grant', () => {
      expect(can(grant({}), 'product.read')).toBe(false);
    });
  });

  describe('layer 2 — attribute scope', () => {
    it('ignores scope when no resource is supplied', () => {
      const g = grant({
        permissions: new Set(['order.approve']),
        roleScopes: [
          {
            permissions: new Set(['order.approve']),
            scope: { approvalLimit: 1000 },
          },
        ],
      });
      expect(can(g, 'order.approve')).toBe(true);
    });

    it('allows an amount within the approval limit', () => {
      const g = grant({
        permissions: new Set(['order.approve']),
        roleScopes: [
          {
            permissions: new Set(['order.approve']),
            scope: { approvalLimit: 5000 },
          },
        ],
      });
      expect(can(g, 'order.approve', { amount: 4000 })).toBe(true);
    });

    it('denies an amount over the approval limit', () => {
      const g = grant({
        permissions: new Set(['order.approve']),
        roleScopes: [
          {
            permissions: new Set(['order.approve']),
            scope: { approvalLimit: 5000 },
          },
        ],
      });
      expect(can(g, 'order.approve', { amount: 6000 })).toBe(false);
    });

    it('is additive: the most permissive granting role wins', () => {
      const g = grant({
        permissions: new Set(['order.approve']),
        roleScopes: [
          {
            permissions: new Set(['order.approve']),
            scope: { approvalLimit: 1000 },
          },
          {
            permissions: new Set(['order.approve']),
            scope: { approvalLimit: 9000 },
          },
        ],
      });
      expect(can(g, 'order.approve', { amount: 6000 })).toBe(true);
    });

    it('treats a permission with no scoped role as unconstrained', () => {
      const g = grant({
        permissions: new Set(['order.approve']),
        // scope attached to a DIFFERENT permission set only
        roleScopes: [
          {
            permissions: new Set(['product.read']),
            scope: { approvalLimit: 10 },
          },
        ],
      });
      expect(can(g, 'order.approve', { amount: 999999 })).toBe(true);
    });

    it('enforces warehouse scope', () => {
      const g = grant({
        permissions: new Set(['product.update']),
        roleScopes: [
          {
            permissions: new Set(['product.update']),
            scope: { warehouses: ['kochi'] },
          },
        ],
      });
      expect(can(g, 'product.update', { warehouseId: 'kochi' })).toBe(true);
      expect(can(g, 'product.update', { warehouseId: 'delhi' })).toBe(false);
    });

    it('still requires the RBAC gate even with a satisfying scope', () => {
      const g = grant({
        permissions: new Set([]), // no permission at all
        roleScopes: [
          {
            permissions: new Set(['order.approve']),
            scope: { approvalLimit: 9999 },
          },
        ],
      });
      expect(can(g, 'order.approve', { amount: 1 })).toBe(false);
    });
  });
});
