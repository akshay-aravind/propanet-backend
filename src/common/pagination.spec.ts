import { BadRequestException } from '@nestjs/common';
import { COUNT_CAP, MAX_OFFSET, pageResult, pageWindow } from './pagination';

const sizes = { default: 20, max: 100 };

describe('pageWindow', () => {
  it('defaults and clamps the page size', () => {
    expect(pageWindow({}, sizes)).toEqual({ page: 1, limit: 20, skip: 0 });
    expect(pageWindow({ limit: 10_000 }, sizes).limit).toBe(100);
    expect(pageWindow({ limit: 0, page: 0 }, sizes)).toEqual({
      page: 1,
      limit: 1,
      skip: 0,
    });
  });

  it('computes the offset of a page', () => {
    expect(pageWindow({ page: 3, limit: 25 }, sizes).skip).toBe(50);
  });

  it('refuses a page deeper than MAX_OFFSET instead of scanning to it', () => {
    const deepest = MAX_OFFSET / 20 + 1;
    expect(pageWindow({ page: deepest }, sizes).skip).toBe(MAX_OFFSET);
    expect(() => pageWindow({ page: deepest + 1 }, sizes)).toThrow(
      BadRequestException,
    );
    expect(() => pageWindow({ page: 10_000_000 }, sizes)).toThrow(
      BadRequestException,
    );
  });
});

describe('pageResult', () => {
  it('reports the next page honestly', () => {
    const { meta } = pageResult([], { total: 45, page: 2, limit: 20 });
    expect(meta).toEqual({
      total: 45,
      totalIsExact: true,
      page: 2,
      limit: 20,
      totalPages: 3,
      hasNextPage: true,
    });
  });

  it('never advertises a page the server would refuse', () => {
    // A capped count comes back as COUNT_CAP: "at least this many".
    const { meta } = pageResult([], { total: COUNT_CAP, page: 1, limit: 20 });
    expect(meta.totalIsExact).toBe(false);
    expect(meta.totalPages).toBe(MAX_OFFSET / 20 + 1);
    expect(() =>
      pageWindow({ page: meta.totalPages, limit: 20 }, sizes),
    ).not.toThrow();
  });

  it('counts far enough to find the last reachable page at any page size', () => {
    for (const limit of [1, 7, 20, 24, 60, 100]) {
      const lastReachable = Math.floor(MAX_OFFSET / limit) + 1;
      // The cap must exceed the last reachable page's final row, or a list could
      // end one page early.
      expect(COUNT_CAP).toBeGreaterThan(lastReachable * limit);
    }
  });
});
