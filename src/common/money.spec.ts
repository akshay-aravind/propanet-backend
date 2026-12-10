import { lineTotal, round2, totalsFor } from './money';

describe('money', () => {
  describe('round2', () => {
    it('rounds to two decimal places', () => {
      expect(round2(1.234)).toBe(1.23);
      expect(round2(1.235)).toBe(1.24);
      expect(round2(10)).toBe(10);
    });

    it('handles the binary-float boundary cases that bite naive rounding', () => {
      // 1.005 is stored as 1.00499999…, so Math.round(1.005 * 100) gives 100.
      expect(round2(1.005)).toBe(1.01);
      expect(round2(8.165)).toBe(8.17);
    });

    it('rounds away from zero for negatives', () => {
      expect(round2(-1.234)).toBe(-1.23);
    });
  });

  describe('lineTotal', () => {
    it('extends quantity by unit price', () => {
      expect(lineTotal({ quantity: 3, unitPrice: 12.5 })).toBe(37.5);
    });

    it('rounds the extension once', () => {
      // 3 × 0.1 is 0.30000000000000004 in binary floating point.
      expect(lineTotal({ quantity: 3, unitPrice: 0.1 })).toBe(0.3);
    });
  });

  describe('totalsFor', () => {
    it('sums lines and applies tax', () => {
      const totals = totalsFor(
        [
          { quantity: 2, unitPrice: 100 },
          { quantity: 1, unitPrice: 50 },
        ],
        0.05,
      );

      expect(totals.subtotal).toBe(250);
      expect(totals.taxTotal).toBe(12.5);
      expect(totals.total).toBe(262.5);
    });

    it('keeps the stored lines adding up to the stored subtotal exactly', () => {
      // The property an invoice has to satisfy: summing what is shown per line must
      // equal what is shown as the subtotal, with no cent appearing or vanishing.
      const lines = Array.from({ length: 7 }, () => ({
        quantity: 3,
        unitPrice: 19.99,
      }));

      const totals = totalsFor(lines, 0.05);
      const sumOfLines = lines.reduce((sum, l) => sum + lineTotal(l), 0);

      expect(totals.subtotal).toBe(round2(sumOfLines));
      expect(totals.total).toBe(round2(totals.subtotal + totals.taxTotal));
    });

    it('handles a zero tax rate', () => {
      const totals = totalsFor([{ quantity: 1, unitPrice: 42 }], 0);
      expect(totals).toEqual({ subtotal: 42, taxTotal: 0, total: 42 });
    });

    it('returns zeroes for an empty document', () => {
      expect(totalsFor([], 0.05)).toEqual({
        subtotal: 0,
        taxTotal: 0,
        total: 0,
      });
    });
  });
});
