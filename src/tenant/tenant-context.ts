/**
 * The identity of the caller for a single tenant-scoped request. Resolved ONCE by
 * TenantContextMiddleware from the verified tenant JWT — never from a URL, query
 * string, or header — and carried through the request via AsyncLocalStorage.
 */
export interface TenantContext {
  userId: string;
  businessId: string;
  membershipId: string;
  permsVersion: number;
  /**
   * What the business is set up to do, re-read with the membership on every request
   * (so a capability change takes effect on the next one). Capability says what the
   * BUSINESS does; permissions say what this PERSON may do there. Buying services
   * check `canBuy`, selling services `canSell` — see requireCapability().
   */
  canBuy: boolean;
  canSell: boolean;
}
