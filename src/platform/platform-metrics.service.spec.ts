import { PlatformDbService } from '../tenant/platform-db.service';
import { WorkService } from '../work/work.service';
import {
  METRICS_TTL_MS,
  PlatformMetricsService,
} from './platform-metrics.service';

/**
 * A PlatformDbService whose transactions return canned aggregates. One computation
 * opens TRANSACTIONS_PER_RUN transactions (the groups run side by side).
 */
const TRANSACTIONS_PER_RUN = 3;

function fakeDb() {
  const tx = {
    business: { count: jest.fn().mockResolvedValue(3) },
    catalogProduct: { count: jest.fn().mockResolvedValue(10) },
    order: {
      groupBy: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _sum: { total: 0 } }),
      count: jest.fn().mockResolvedValue(0),
    },
    invoice: {
      aggregate: jest
        .fn()
        .mockResolvedValue({ _sum: { total: 0, amountPaid: 0 } }),
    },
    purchaseOrder: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { subtotal: 0 } }),
    },
    supplierPayable: {
      aggregate: jest.fn().mockResolvedValue({
        _sum: { amount: 0, amountPaid: 0 },
        _count: { _all: 0 },
      }),
    },
    productRequest: { count: jest.fn().mockResolvedValue(0) },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const db = {
    withPlatform: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  return {
    db: db as unknown as PlatformDbService,
    withPlatform: db.withPlatform,
  };
}

const work = {
  counts: jest.fn().mockResolvedValue({ pending: 0, failed: 0 }),
} as unknown as WorkService;

describe('PlatformMetricsService cache', () => {
  afterEach(() => jest.useRealTimers());

  it('serves one computation for the TTL, then recomputes', async () => {
    jest.useFakeTimers();
    const { db, withPlatform } = fakeDb();
    const service = new PlatformMetricsService(db, work);

    await service.overview();
    await service.overview();
    expect(withPlatform).toHaveBeenCalledTimes(TRANSACTIONS_PER_RUN);

    jest.advanceTimersByTime(METRICS_TTL_MS + 1);
    await service.overview();
    expect(withPlatform).toHaveBeenCalledTimes(2 * TRANSACTIONS_PER_RUN);
  });

  it('shares an in-flight computation between concurrent requests', async () => {
    const { db, withPlatform } = fakeDb();
    const service = new PlatformMetricsService(db, work);

    const [a, b] = await Promise.all([service.overview(), service.overview()]);
    expect(withPlatform).toHaveBeenCalledTimes(TRANSACTIONS_PER_RUN);
    expect(a).toBe(b);
    expect(a.asOf).toEqual(expect.any(String));
  });

  it('does not keep serving a failure', async () => {
    const { db, withPlatform } = fakeDb();
    withPlatform.mockRejectedValueOnce(new Error('database down'));
    const service = new PlatformMetricsService(db, work);

    await expect(service.overview()).rejects.toThrow('database down');
    await expect(service.overview()).resolves.toMatchObject({
      businesses: { total: 3 },
      catalogue: { listedProducts: 10 },
    });
    expect(withPlatform).toHaveBeenCalledTimes(2 * TRANSACTIONS_PER_RUN);
  });
});
