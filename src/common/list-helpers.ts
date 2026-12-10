/**
 * Two query shapes every list here needs, done in the way that stays fast at scale.
 */

/**
 * Child counts ("3 lines") for ONE PAGE of parents, keyed by parent id.
 *
 * Not Prisma's relation `_count`: Prisma 7 compiles that to a LEFT JOIN against
 * `SELECT parent_id, COUNT(*) FROM child GROUP BY parent_id` over the WHOLE child
 * table, filtered only afterwards. Under RLS that is a sequential scan of every child
 * row the caller can see — or, for a table the caller cannot see at all, of every
 * row just to find none. Measured on the 1M-order fixture: a buyer's 20-order page
 * took 4.4 s (3M order lines), a supplier's purchase orders 2.7 s, the staff
 * catalogue 3.2 s. A groupBy restricted to the page's ids uses the child's parent
 * index and costs milliseconds.
 *
 * Pass the groupBy result; parents with no children are absent and read as 0.
 */
export function countsByParent<K extends string>(
  groups: readonly ({ _count: { _all: number } } & Record<K, unknown>)[],
  key: K,
): (parentId: string) => number {
  const counts = new Map<unknown, number>(
    groups.map((group) => [group[key], group._count._all]),
  );
  return (parentId) => counts.get(parentId) ?? 0;
}

/**
 * A search on a document reference ("ORD-00042") that can use the unique index.
 *
 * A substring match (`ILIKE '%…%'`) can never use an index behind a row-security
 * policy — the operator is not LEAKPROOF (docs/scalability.md) — so it scans the
 * caller's whole table. Equality is leakproof. When the search is a complete
 * reference in the document's own format, match it exactly; anything else (a partial
 * number, a name) falls back to the substring search.
 */
export function referenceSearch<F extends string>(
  search: string,
  prefix: string,
  field: F,
): Record<F, string | { contains: string; mode: 'insensitive' }> {
  const exact = search.trim().toUpperCase();
  const value = new RegExp(`^${prefix}-\\d+$`).test(exact)
    ? exact
    : { contains: search.trim(), mode: 'insensitive' as const };
  return { [field]: value } as Record<
    F,
    string | { contains: string; mode: 'insensitive' }
  >;
}
