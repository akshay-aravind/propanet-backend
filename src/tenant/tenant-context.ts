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
}
