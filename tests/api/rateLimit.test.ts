import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLimiter } from '../../src/utils/rateLimit.js';

describe('createLimiter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('espace les appels et les sert dans l\'ordre', async () => {
    const limit = createLimiter(1000);
    const starts: Array<[string, number]> = [];
    const t0 = Date.now();
    const run = (name: string) => limit().then(() => starts.push([name, Date.now() - t0]));
    const all = Promise.all([run('a'), run('b'), run('c')]);
    await vi.advanceTimersByTimeAsync(2000);
    await all;
    expect(starts).toEqual([['a', 0], ['b', 1000], ['c', 2000]]);
  });

  it('ne retarde pas un appel après une période calme', async () => {
    const limit = createLimiter(1000);
    await limit();
    await vi.advanceTimersByTimeAsync(5000);
    let done = false;
    void limit().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
  });
});
