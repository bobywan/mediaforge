import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchJson } from '../../src/utils/http.js';
import { createLimiter } from '../../src/utils/rateLimit.js';
import { mockFetch } from './helpers.js';

afterEach(() => vi.useRealTimers());

async function waitBeforeRetry(header: string, status = 429): Promise<number> {
  vi.useFakeTimers();
  const fetch = mockFetch([{ status, body: {}, headers: { 'retry-after': header } }, { body: { ok: true } }]);
  const result = fetchJson('https://x.test/a', { fetch, retryDelayMs: 1 });
  let waited = 0;
  while (fetch.mock.calls.length < 2 && waited < 60_000) {
    await vi.advanceTimersByTimeAsync(10);
    waited += 10;
  }
  await expect(result).resolves.toEqual({ ok: true });
  return waited;
}

describe('Retry-After : valeurs limites', () => {
  it('0 : réessaie sans attendre', async () => expect(await waitBeforeRetry('0')).toBeLessThanOrEqual(10));
  it('négatif : délai par défaut', async () => expect(await waitBeforeRetry('-5')).toBeLessThanOrEqual(10));
  it('Infinity : délai par défaut, pas de blocage', async () => expect(await waitBeforeRetry('Infinity')).toBeLessThanOrEqual(10));
  it('énorme : borné à 30 s', async () => expect(await waitBeforeRetry('99999999999')).toBe(30_000));
  it('date HTTP : délai par défaut', async () =>
    expect(await waitBeforeRetry('Wed, 21 Oct 2099 07:28:00 GMT')).toBeLessThanOrEqual(10));
  it('ignoré sur un 503 (délai par défaut)', async () => expect(await waitBeforeRetry('20', 503)).toBeLessThanOrEqual(10));
});

describe('createLimiter : concurrence', () => {
  it('garde l\'espacement avec 50 appels simultanés', async () => {
    vi.useFakeTimers();
    const limit = createLimiter(100);
    const t0 = Date.now();
    const starts: number[] = [];
    const all = Promise.all(Array.from({ length: 50 }, () => limit().then(() => starts.push(Date.now() - t0))));
    await vi.advanceTimersByTimeAsync(50 * 100);
    await all;
    expect(starts).toEqual(Array.from({ length: 50 }, (_, i) => i * 100));
  });

  it('intervalle 0 : aucun retard', async () => {
    const limit = createLimiter(0);
    await Promise.all([limit(), limit(), limit()]);
  });
});

describe('Retry-After vide', () => {
  it('n\'est pas lu comme « 0 s » (pas de retry immédiat)', async () => {
    vi.useFakeTimers();
    const fetch = mockFetch([{ status: 429, body: {}, headers: { 'retry-after': '' } }, { body: { ok: true } }]);
    const result = fetchJson('https://x.test/a', { fetch, retryDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(100);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toEqual({ ok: true });
  });
});
