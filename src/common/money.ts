/**
 * Money arithmetic for trade documents.
 *
 * Amounts are stored as `Float` (double precision) to match the pre-existing
 * `Product.price` column, so every operation here rounds to 2 decimal places at each
 * step rather than letting binary-float error accumulate across a document's lines.
 * Round-per-step is what keeps `sum(lineTotal) === subtotal` exactly true, which is
 * the property an invoice has to satisfy.
 *
 * KNOWN LIMITATION: double is not the right storage type for money. The correct
 * fix is `@db.Decimal(12, 2)` (or integer minor units) across every amount column,
 * which is a focused migration touching the API contract and the client — see
 * docs/ROADMAP.md. Until then, this module is the single place money is computed, so
 * that change has exactly one place to land.
 */

/**
 * Round to 2dp, half-away-from-zero.
 *
 * Multiplying by 100 and rounding is wrong, and wrong in a way that only shows up on
 * some values: 8.165 is held as 8.16499999999999915, so `Math.round(8.165 * 100)`
 * gives 816 and the customer is short a cent. Nudging by Number.EPSILON does not fix
 * it either — EPSILON is the gap between representable numbers near 1, and the gap
 * near 8 is eight times larger.
 *
 * Shifting the DECIMAL exponent through a string sidesteps the binary scaling
 * entirely: "8.165e2" parses to exactly 816.5, which rounds to 817.
 */
export function round2(value: number): number {
  if (!Number.isFinite(value)) return value;

  // Half-away-from-zero is the money convention; Math.round is half-up, which would
  // round -1.235 to -1.23 instead of -1.24.
  const sign = value < 0 ? -1 : 1;
  const abs = Math.abs(value);

  const shifted = shiftExponent(abs, 2);
  const rounded = Math.round(shifted);
  const result = shiftExponent(rounded, -2);

  // -0 is a valid double but a confusing amount of money.
  return sign * result || 0;
}

/**
 * Move a number's decimal point by `places`, via its decimal string form.
 * Falls back to arithmetic for magnitudes JavaScript already prints in exponential
 * notation — far outside any plausible money value, but not worth returning NaN for.
 */
function shiftExponent(value: number, places: number): number {
  const text = value.toString();
  if (text.includes('e') || text.includes('E')) {
    return value * Math.pow(10, places);
  }
  return Number(`${text}e${places}`);
}

export interface PricedLine {
  quantity: number;
  unitPrice: number;
}

export interface DocumentTotals {
  subtotal: number;
  taxTotal: number;
  total: number;
}

/** The line's extended amount, rounded once. */
export function lineTotal(line: PricedLine): number {
  return round2(line.quantity * line.unitPrice);
}

/**
 * An average price per unit: `total / quantity`, deliberately UNROUNDED. Null for no
 * units.
 *
 * A quantity priced in parts (100 at 10.00 + 50 at 12.00 = 1,600.00) has no exact
 * two-decimal unit price — 10.666… — so the total is what is exact and stored, and
 * the average is shown rounded (10.67) but kept unrounded, so that
 * `lineTotal({ quantity, unitPrice: average })` gives the exact total back.
 */
export function effectiveUnit(total: number, quantity: number): number | null {
  return quantity > 0 ? total / quantity : null;
}

/**
 * A line supplied in parts at different prices (the cheapest supplier's stock ran
 * out), sold to the buyer at ONE blended price: the parts' total spread evenly over
 * the whole quantity and rounded to the fils, and the line total is that price times
 * the quantity — so the unit price the buyer reads always multiplies out to the total
 * they pay. The rounding (at most half a fils a unit, either way) is Propanet's; each
 * supplier is still paid its own cost on its purchase order.
 *
 * One part is an ordinary line at its own price.
 */
export function blendedLine(parts: readonly PricedLine[]): {
  quantity: number;
  lineTotal: number;
  unitPrice: number;
} {
  const quantity = parts.reduce((sum, part) => sum + part.quantity, 0);
  if (parts.length === 1) {
    return {
      quantity,
      lineTotal: lineTotal(parts[0]),
      unitPrice: parts[0].unitPrice,
    };
  }
  const exact = parts.reduce((sum, part) => sum + lineTotal(part), 0);
  const unitPrice = quantity > 0 ? round2(exact / quantity) : 0;
  return { quantity, unitPrice, lineTotal: lineTotal({ quantity, unitPrice }) };
}

/**
 * Sum lines into document totals at a given tax rate (e.g. 0.05 for 5% UAE VAT).
 * The subtotal is the sum of ALREADY-ROUNDED line totals, so the stored lines always
 * add up to the stored subtotal exactly.
 */
export function totalsFor(
  lines: readonly PricedLine[],
  taxRate: number,
): DocumentTotals {
  return totalsOfLines(
    lines.map((line) => lineTotal(line)),
    taxRate,
  );
}

/**
 * Document totals from line totals already worked out (a blended line, say).
 */
export function totalsOfLines(
  lineTotals: readonly number[],
  taxRate: number,
): DocumentTotals {
  const subtotal = round2(lineTotals.reduce((sum, total) => sum + total, 0));
  const taxTotal = round2(subtotal * taxRate);
  return { subtotal, taxTotal, total: round2(subtotal + taxTotal) };
}
