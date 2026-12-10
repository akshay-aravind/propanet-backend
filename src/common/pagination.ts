import { BadRequestException } from '@nestjs/common';

/**
 * Offset pagination for every list endpoint, in one place.
 *
 * Every list used to carry its own copy of the same clamp-and-count arithmetic, and
 * the copies had begun to disagree (one did not floor `limit` at 1). They also
 * shared a hole: nothing bounded `page`. `?page=10000000` is an OFFSET of hundreds
 * of millions, and Postgres answers an OFFSET by walking and discarding every row
 * before it — a single request that scans the whole table, repeatable at will.
 *
 * MAX_OFFSET closes that. Ten thousand rows is far past what anyone pages through
 * by hand; beyond it the answer is a search or a filter, not "page 501". The meta a
 * list returns caps `totalPages` at the last reachable page, so a client rendering
 * page links never offers one the server would refuse.
 *
 * When a list genuinely needs to be walked end to end (an export, a sync), that is
 * the trigger for keyset (cursor) pagination on (createdAt, id) — every list here
 * already orders by exactly that pair, so the indexes it needs are the ones in use.
 */
export const MAX_OFFSET = 10_000;

/** The largest page size any list allows. `pageWindow` callers must stay within it. */
const LARGEST_PAGE = 100;

/**
 * How far a list's COUNT goes before it stops. Pass as `take` to `count()`:
 *
 *   tx.order.count({ where, take: COUNT_CAP })
 *
 * An exact COUNT(*) is a full walk of every matching row, run on every page load for
 * the footer's "N results" — at 1M listed products it was ~290 ms of a 293 ms
 * storefront request, and it grows with the table. Nobody can page past MAX_OFFSET,
 * so counting beyond the last reachable page buys nothing: the cap is enough to know
 * that page exists. Past it, `meta.totalIsExact` is false and a client shows
 * "10,000+".
 */
export const COUNT_CAP = MAX_OFFSET + LARGEST_PAGE + 1;

export interface PageQuery {
  page?: number;
  limit?: number;
}

export interface PageWindow {
  page: number;
  limit: number;
  skip: number;
}

export interface PageMeta {
  /** Exact when `totalIsExact`; otherwise a lower bound (the count stopped at COUNT_CAP). */
  total: number;
  totalIsExact: boolean;
  page: number;
  limit: number;
  totalPages: number;
  hasNextPage: boolean;
}

/** Clamp the requested page and size, and refuse a page deeper than MAX_OFFSET. */
export function pageWindow(
  query: PageQuery,
  sizes: { default: number; max: number },
): PageWindow {
  // COUNT_CAP is sized for pages up to LARGEST_PAGE; a bigger page could make the
  // last reachable page look like the last page when it is not.
  if (sizes.max > LARGEST_PAGE) {
    throw new Error(`Page size ${sizes.max} exceeds LARGEST_PAGE`);
  }
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const limit = Math.min(
    sizes.max,
    Math.max(1, Math.floor(query.limit ?? sizes.default)),
  );
  const skip = (page - 1) * limit;

  if (skip > MAX_OFFSET) {
    throw new BadRequestException(
      'That page is too far into the results. Narrow them with a search or filter.',
    );
  }
  return { page, limit, skip };
}

/** Wrap one page of rows in the `{ data, meta }` envelope every list returns. */
export function pageResult<T>(
  data: T[],
  { total, page, limit }: { total: number; page: number; limit: number },
): { data: T[]; meta: PageMeta } {
  const lastReachable = Math.floor(MAX_OFFSET / limit) + 1;
  const totalPages = Math.min(Math.ceil(total / limit), lastReachable);
  return {
    data,
    meta: {
      total,
      totalIsExact: total < COUNT_CAP,
      page,
      limit,
      totalPages,
      hasNextPage: page < totalPages,
    },
  };
}
