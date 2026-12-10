import { normalizeCategories, scopeFor } from './buyer-scope';

describe('buyer catalogue scope', () => {
  it('is every listed product when no categories are set', () => {
    expect(scopeFor([])).toEqual({ listed: true });
  });

  it('narrows listed products to the business categories', () => {
    expect(scopeFor(['Dairy', 'Bakery'])).toEqual({
      listed: true,
      category: { in: ['Dairy', 'Bakery'] },
    });
  });

  it('never drops the listed filter', () => {
    expect(scopeFor(['Dairy']).listed).toBe(true);
  });
});

describe('normalizeCategories', () => {
  it('trims, drops blanks and duplicates, and sorts', () => {
    expect(
      normalizeCategories([' Dairy', 'Bakery ', '', '   ', 'Dairy']),
    ).toEqual(['Bakery', 'Dairy']);
  });

  it('keeps an empty list empty (the whole catalogue)', () => {
    expect(normalizeCategories([])).toEqual([]);
  });
});
