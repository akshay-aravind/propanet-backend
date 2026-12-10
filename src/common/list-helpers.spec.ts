import { countsByParent, referenceSearch } from './list-helpers';

describe('countsByParent', () => {
  it('reads a groupBy into per-parent counts, with 0 for parents it did not see', () => {
    const count = countsByParent(
      [
        { orderId: 'o1', _count: { _all: 3 } },
        { orderId: 'o2', _count: { _all: 1 } },
      ],
      'orderId',
    );
    expect(count('o1')).toBe(3);
    expect(count('o2')).toBe(1);
    expect(count('o3')).toBe(0);
  });
});

describe('referenceSearch', () => {
  it('matches a complete reference exactly, case-insensitively typed', () => {
    expect(referenceSearch(' ord-00042 ', 'ORD', 'reference')).toEqual({
      reference: 'ORD-00042',
    });
    expect(referenceSearch('PN-800391', 'PN', 'sku')).toEqual({
      sku: 'PN-800391',
    });
  });

  it('falls back to a substring search for anything partial', () => {
    expect(referenceSearch('00042', 'ORD', 'reference')).toEqual({
      reference: { contains: '00042', mode: 'insensitive' },
    });
    expect(referenceSearch('ORD-', 'ORD', 'reference')).toEqual({
      reference: { contains: 'ORD-', mode: 'insensitive' },
    });
    // Another document's reference is not this document's.
    expect(referenceSearch('PO-12', 'ORD', 'reference')).toEqual({
      reference: { contains: 'PO-12', mode: 'insensitive' },
    });
  });
});
