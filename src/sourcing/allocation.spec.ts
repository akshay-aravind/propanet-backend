import { lineTotal, blendedLine } from '../common/money';
import {
  AllocationCandidate,
  allocateCheapest,
  priceTiers,
  rankOffers,
} from './allocation';

const offer = (
  offerId: string,
  available: number,
  unitCost: number,
  extra: Partial<AllocationCandidate> = {},
): AllocationCandidate => ({
  offerId,
  supplierBusinessId: `supplier-${offerId}`,
  unitCost,
  available,
  ...extra,
});

/** The shares as `offer: quantity`, for readable expectations. */
const shares = (result: ReturnType<typeof allocateCheapest>) =>
  Object.fromEntries(result.allocations.map((a) => [a.offerId, a.quantity]));

describe('allocateCheapest', () => {
  it('takes everything from one supplier when it has enough (one supplier)', () => {
    const result = allocateCheapest([offer('A', 100, 10)], 50);
    expect(shares(result)).toEqual({ A: 50 });
    expect(result.totalCost).toBe(500);
    expect(result.effectiveUnitCost).toBe(10);
    expect(result.fulfilledQuantity).toBe(50);
    expect(result.remainingQuantity).toBe(0);
  });

  it('uses only the cheapest supplier when it covers the quantity', () => {
    const result = allocateCheapest(
      [offer('B', 100, 12), offer('A', 100, 10)],
      100,
    );
    expect(shares(result)).toEqual({ A: 100 });
    expect(result.effectiveUnitCost).toBe(10);
  });

  it('runs into the next supplier only for the units the cheapest one lacks', () => {
    const result = allocateCheapest(
      [offer('A', 100, 10), offer('B', 100, 12)],
      150,
    );
    expect(shares(result)).toEqual({ A: 100, B: 50 });
    expect(result.totalCost).toBe(1600);
    expect(result.effectiveUnitCost).toBeCloseTo(10.6667, 4);
    // The unrounded average gives the exact total back.
    expect(
      lineTotal({ quantity: 150, unitPrice: result.effectiveUnitCost! }),
    ).toBe(1600);
  });

  it('prices a single unit past the cheapest stock at the next price (101 units)', () => {
    const result = allocateCheapest(
      [offer('A', 100, 10), offer('B', 100, 12)],
      101,
    );
    expect(shares(result)).toEqual({ A: 100, B: 1 });
    expect(result.totalCost).toBe(1012);
    expect(result.effectiveUnitCost).toBeCloseTo(10.02, 2);
  });

  it('spreads across three suppliers, cheapest first', () => {
    const result = allocateCheapest(
      [offer('C', 150, 12), offer('A', 100, 10), offer('B', 80, 11)],
      250,
    );
    expect(result.allocations.map((a) => [a.offerId, a.quantity])).toEqual([
      ['A', 100],
      ['B', 80],
      ['C', 70],
    ]);
    expect(result.allocations.map((a) => a.lineCost)).toEqual([1000, 880, 840]);
    expect(result.totalCost).toBe(2720);
    expect(result.effectiveUnitCost).toBe(10.88);
  });

  it('moves the next supplier up when the cheapest is no longer eligible', () => {
    // The caller drops ineligible offers (unlisted, lapsed); an offer with no stock
    // left is skipped here.
    const before = allocateCheapest(
      [offer('A', 100, 10), offer('B', 100, 12)],
      50,
    );
    expect(shares(before)).toEqual({ A: 50 });

    const unlisted = allocateCheapest([offer('B', 100, 12)], 50);
    expect(shares(unlisted)).toEqual({ B: 50 });

    const soldOut = allocateCheapest(
      [offer('A', 0, 10), offer('B', 100, 12)],
      50,
    );
    expect(shares(soldOut)).toEqual({ B: 50 });
  });

  it('reports what cannot be covered instead of pricing it', () => {
    const result = allocateCheapest(
      [offer('A', 100, 10), offer('B', 100, 12), offer('C', 50, 14)],
      500,
    );
    expect(result.fulfilledQuantity).toBe(250);
    expect(result.remainingQuantity).toBe(250);
    expect(result.totalCost).toBe(1000 + 1200 + 700);
    // The average is over the units covered, never the units asked for.
    expect(result.effectiveUnitCost).toBe(2900 / 250);
  });

  it('covers nothing, and says so, when no offer is available', () => {
    const result = allocateCheapest([], 10);
    expect(result.allocations).toEqual([]);
    expect(result.remainingQuantity).toBe(10);
    expect(result.effectiveUnitCost).toBeNull();
  });

  it('breaks a tie on cost the same way every time', () => {
    const tied = [offer('B', 100, 10), offer('A', 100, 10)];
    // Without a preference, the lower offer id goes first, whatever the input order.
    expect(shares(allocateCheapest(tied, 120))).toEqual({ A: 100, B: 20 });
    expect(shares(allocateCheapest([...tied].reverse(), 120))).toEqual({
      A: 100,
      B: 20,
    });

    // Staff's preferred offer wins the tie…
    const preferB = [
      offer('A', 100, 10),
      offer('B', 100, 10, { preferred: true }),
    ];
    expect(shares(allocateCheapest(preferB, 120))).toEqual({ B: 100, A: 20 });

    // …but never beats a cheaper offer.
    const dearPreferred = [
      offer('A', 100, 10),
      offer('B', 100, 11, { preferred: true }),
    ];
    expect(shares(allocateCheapest(dearPreferred, 120))).toEqual({
      A: 100,
      B: 20,
    });
  });

  it('allocates each product independently', () => {
    const products = {
      productA: [offer('A1', 10, 5), offer('B1', 10, 6)],
      productB: [offer('C2', 10, 7), offer('D2', 10, 8)],
      productC: [offer('A3', 10, 9)],
    };
    const result = Object.fromEntries(
      Object.entries(products).map(([id, offers]) => [
        id,
        shares(allocateCheapest(offers, 15)),
      ]),
    );
    expect(result).toEqual({
      productA: { A1: 10, B1: 5 },
      productB: { C2: 10, D2: 5 },
      productC: { A3: 10 },
    });
  });

  it('refuses a quantity that is not a whole number of units', () => {
    expect(() => allocateCheapest([offer('A', 10, 1)], 1.5)).toThrow(
      RangeError,
    );
    expect(() => allocateCheapest([offer('A', 10, 1)], -1)).toThrow(RangeError);
  });
});

describe('rankOffers', () => {
  it('does not reorder its input', () => {
    const input = [offer('B', 1, 12), offer('A', 1, 10)];
    rankOffers(input);
    expect(input.map((o) => o.offerId)).toEqual(['B', 'A']);
  });
});

describe('priceTiers', () => {
  it("shows the buyer Propanet's prices, cheapest first, merged by price", () => {
    const { allocations } = allocateCheapest(
      [
        offer('A', 100, 10, { unitPrice: 12 }),
        offer('B', 30, 11, { unitPrice: 14.4 }),
        offer('C', 100, 11.5, { unitPrice: 14.4 }),
      ],
      150,
    );
    const tiers = priceTiers(allocations);
    expect(tiers).toEqual([
      { quantity: 100, unitPrice: 12 },
      { quantity: 50, unitPrice: 14.4 },
    ]);
    // Nothing in a tier says which offer or supplier it came from.
    expect(Object.keys(tiers[0]).sort()).toEqual(['quantity', 'unitPrice']);

    // One price for every unit, and it multiplies out to the total.
    const line = blendedLine(tiers);
    expect(line.unitPrice).toBe(12.8);
    expect(line.lineTotal).toBe(1920);
  });

  it('blends to a price rounded to the fils that multiplies out exactly', () => {
    // 100 at 12.00 + 1 at 13.20 = 1,213.20 over 101 units = 12.0119… → 12.01.
    const line = blendedLine([
      { quantity: 100, unitPrice: 12 },
      { quantity: 1, unitPrice: 13.2 },
    ]);
    expect(line.unitPrice).toBe(12.01);
    expect(line.lineTotal).toBe(1213.01);
    expect(blendedLine([{ quantity: 3, unitPrice: 9.99 }])).toEqual({
      quantity: 3,
      unitPrice: 9.99,
      lineTotal: 29.97,
    });
  });

  it('collapses to one price when every share sells at the same price', () => {
    const { allocations } = allocateCheapest(
      [
        offer('A', 100, 10, { unitPrice: 15 }),
        offer('B', 100, 12, { unitPrice: 15 }),
      ],
      150,
    );
    expect(priceTiers(allocations)).toEqual([{ quantity: 150, unitPrice: 15 }]);
    expect(blendedLine(priceTiers(allocations))).toEqual({
      quantity: 150,
      lineTotal: 2250,
      unitPrice: 15,
    });
  });

  it('refuses to show a buyer a share nobody priced', () => {
    const { allocations } = allocateCheapest([offer('A', 10, 1)], 5);
    expect(() => priceTiers(allocations)).toThrow();
  });
});
