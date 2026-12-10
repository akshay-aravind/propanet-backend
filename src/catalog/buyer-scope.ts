import { Prisma } from '@prisma/client';

/**
 * Which catalogue products a buyer may see and buy: listed ones, narrowed to the
 * categories Propanet has set for the business (Business.catalogCategories). An empty
 * list is the whole catalogue.
 *
 * Every buyer read of catalog_products goes through this — browse, a product page,
 * the price of a quantity, the category facet, the saved list, the basket, checkout
 * and a request's catalogue lines — so a product outside the buyer's categories is
 * "not found" everywhere, exactly like an unlisted one. Staff paths (the catalogue
 * console, Propanet's quotes) do not use it.
 *
 * Read inside the caller's tenant transaction: the business row is the caller's own
 * (tenant_isolation on businesses), so a change staff make applies to the very next
 * request. RLS on catalog_products stays `listed` only, which keeps the storefront's
 * browse indexes usable (docs/scalability.md); `category IN (…)` is an equality
 * filter the `(listed, category, …)` indexes serve.
 */
export async function buyerCatalogScope(
  tx: Prisma.TransactionClient,
  businessId: string,
): Promise<Prisma.CatalogProductWhereInput> {
  const business = await tx.business.findUnique({
    where: { id: businessId },
    select: { catalogCategories: true },
  });
  return scopeFor(business?.catalogCategories ?? []);
}

/** The filter for a set of allowed categories. Exported for tests. */
export function scopeFor(
  categories: readonly string[],
): Prisma.CatalogProductWhereInput {
  return categories.length > 0
    ? { listed: true, category: { in: [...categories] } }
    : { listed: true };
}

/**
 * Clean a category list from staff input: trimmed, blanks dropped, duplicates
 * removed, sorted so the stored value (and its audit entry) is stable.
 */
export function normalizeCategories(categories: readonly string[]): string[] {
  const cleaned = categories
    .map((category) => category.trim())
    .filter((category) => category.length > 0);
  return [...new Set(cleaned)].sort((a, b) => a.localeCompare(b));
}
