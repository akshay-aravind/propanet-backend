import { ForbiddenException } from '@nestjs/common';
import { TenantContext } from './tenant-context';

/**
 * Refuse an action the caller's BUSINESS is not set up for, whatever the person's
 * permissions say.
 *
 * Roles are templates shared by every business, so an Owner at a supplier holds
 * `catalog.browse` and `order.create` too. Without this, a business Propanet
 * onboarded only to sell could shop Propanet's catalogue — seeing Propanet's selling
 * price for the very products it supplies — and place orders nobody intended it to.
 * Capability is the business's contract with Propanet; permission is what one member
 * may do within it. Both must allow the action.
 */
export function requireCapability(
  ctx: Pick<TenantContext, 'canBuy' | 'canSell'>,
  capability: 'buy' | 'sell',
): void {
  const allowed = capability === 'buy' ? ctx.canBuy : ctx.canSell;
  if (!allowed) {
    throw new ForbiddenException(
      capability === 'buy'
        ? 'This business is not set up to buy on Propanet.'
        : 'This business is not set up to sell to Propanet.',
    );
  }
}
