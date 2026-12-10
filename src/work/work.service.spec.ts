import { backoffMs } from './work.service';

describe('background work retry schedule', () => {
  it('backs off exponentially from 30 seconds', () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(5)).toBe(480_000);
  });

  it('never waits longer than an hour between attempts', () => {
    expect(backoffMs(8)).toBe(60 * 60_000);
    expect(backoffMs(50)).toBe(60 * 60_000);
  });

  it('treats a first failure the same whatever the counter says', () => {
    expect(backoffMs(0)).toBe(30_000);
  });
});
