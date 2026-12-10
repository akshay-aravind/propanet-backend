import { BusinessStatus, ProductStatus } from '@prisma/client';
import { isListed } from './listing';

/**
 * `listed` is what Propanet's sourcing reads — routing, catalogue availability, the
 * staff sourcing queue — so these cases are the definition of which offers Propanet
 * may buy from. Every combination is covered deliberately rather than a sample.
 */
describe('isListed', () => {
  const active = BusinessStatus.ACTIVE;
  const suspended = BusinessStatus.SUSPENDED;

  it('lists a published product from an active seller', () => {
    expect(
      isListed({
        status: ProductStatus.PUBLISHED,
        businessStatus: active,
        businessCanSell: true,
      }),
    ).toBe(true);
  });

  it('does not list what the seller has not published', () => {
    for (const status of [ProductStatus.DRAFT, ProductStatus.ARCHIVED]) {
      expect(
        isListed({ status, businessStatus: active, businessCanSell: true }),
      ).toBe(false);
    }
  });

  it('never lists an offer Propanet blocked, whatever the supplier does', () => {
    expect(
      isListed({
        status: ProductStatus.PUBLISHED,
        businessStatus: active,
        businessCanSell: true,
        blocked: true,
      }),
    ).toBe(false);
  });

  it('hides the catalogue of a suspended seller', () => {
    expect(
      isListed({
        status: ProductStatus.PUBLISHED,
        businessStatus: suspended,
        businessCanSell: true,
      }),
    ).toBe(false);
  });

  it('hides the catalogue of a business that may not sell', () => {
    expect(
      isListed({
        status: ProductStatus.PUBLISHED,
        businessStatus: active,
        businessCanSell: false,
      }),
    ).toBe(false);
  });

  it('requires every condition — no single one is sufficient', () => {
    expect(
      isListed({
        status: ProductStatus.DRAFT,
        businessStatus: suspended,
        businessCanSell: false,
      }),
    ).toBe(false);
  });

  it('is reversible: suspension does not destroy the seller intent it reads', () => {
    // The seller's PUBLISHED intent is an input here, never overwritten by it —
    // which is what lets reinstating a business restore exactly what was live.
    const intent = ProductStatus.PUBLISHED;

    expect(
      isListed({
        status: intent,
        businessStatus: suspended,
        businessCanSell: true,
      }),
    ).toBe(false);
    expect(
      isListed({
        status: intent,
        businessStatus: active,
        businessCanSell: true,
      }),
    ).toBe(true);
  });

  it('takes a lapsed offer out of sourcing at its validUntil', () => {
    const now = new Date('2026-09-26T12:00:00Z');
    const offer = {
      status: ProductStatus.PUBLISHED,
      businessStatus: active,
      businessCanSell: true,
      now,
    };
    expect(isListed({ ...offer, validUntil: null })).toBe(true);
    expect(
      isListed({ ...offer, validUntil: new Date('2026-09-27T00:00:00Z') }),
    ).toBe(true);
    expect(isListed({ ...offer, validUntil: now })).toBe(false);
    expect(
      isListed({ ...offer, validUntil: new Date('2026-09-01T00:00:00Z') }),
    ).toBe(false);
  });
});
