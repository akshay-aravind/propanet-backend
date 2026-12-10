/**
 * Upper bounds for numeric input, shared by every DTO that accepts money or counts.
 *
 * These are sanity ceilings, not business rules. Without them a request can carry a
 * quantity past Postgres' int4 range (a 500 instead of a 400) or a price like 1e308
 * that poisons every total it touches. They are deliberately generous; tighten them
 * per field only where the business has an actual limit.
 */

/** Largest unit price or payment accepted, in AED. */
export const MAX_MONEY = 100_000_000;

/** Money is accepted to the fils (2dp); anything finer cannot be invoiced. */
export const MONEY_DECIMALS = { maxDecimalPlaces: 2 } as const;

/** Largest stock level a product may record. Well inside int4. */
export const MAX_STOCK = 1_000_000_000;

/** Largest quantity on a single RFQ, quotation or order line. */
export const MAX_LINE_QUANTITY = 1_000_000;

/** Longest id string accepted in a body or query — cuids and uuids are far shorter. */
export const MAX_ID_LENGTH = 64;
