import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError, fetchJson } from '../../src/utils/http.js';
import { mockFetch } from './helpers.js';

describe('fetchJson : Retry-After et limiteur', () => {
  afterEach(() => vi.useRealTimers());

  async function retryAfterDelay(header: string): Promise<number> {
    vi.useFakeTimers();
    const fetch = mockFetch([{ status: 429, body: {}, headers: { 'retry-after': header } }, { body: { ok: true } }]);
    const result = fetchJson('https://x.test/a', { fetch, retryDelayMs: 1 });
    let waited = 0;
    while (fetch.mock.calls.length < 2 && waited < 60_000) {
      await vi.advanceTimersByTimeAsync(100);
      waited += 100;
    }
    await expect(result).resolves.toEqual({ ok: true });
    return waited;
  }

  it('respecte Retry-After (secondes) sur un 429', async () => {
    expect(await retryAfterDelay('2')).toBe(2000);
  });

  it('borne Retry-After à 30 s', async () => {
    expect(await retryAfterDelay('3600')).toBe(30_000);
  });

  it('retombe sur le délai par défaut si Retry-After est invalide', async () => {
    expect(await retryAfterDelay('bientôt')).toBe(100);
  });

  it('attend le limiteur avant chaque tentative, nouvelles tentatives comprises', async () => {
    const limiter = vi.fn(async () => {});
    const fetch = mockFetch([{ status: 500, body: {} }, { body: {} }]);
    await fetchJson('https://x.test/a', { fetch, limiter, retryDelayMs: 1 });
    expect(limiter).toHaveBeenCalledTimes(2);
  });
});

describe('fetchJson', () => {
  it('réessaie sur une erreur 500 puis réussit', async () => {
    const fetch = mockFetch([{ status: 500, body: {} }, { body: { ok: true } }]);
    expect(await fetchJson('https://x.test/a', { fetch, retryDelayMs: 1 })).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('ne réessaie pas sur un 404', async () => {
    const fetch = mockFetch([{ status: 404, body: {} }, { body: {} }]);
    await expect(fetchJson('https://x.test/a', { fetch, retryDelayMs: 1 })).rejects.toMatchObject({
      status: 404,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('abandonne après les nouvelles tentatives', async () => {
    const fetch = mockFetch([{ status: 503, body: {} }, { status: 503, body: {} }, { status: 503, body: {} }]);
    await expect(fetchJson('https://x.test/a', { fetch, retryDelayMs: 1 })).rejects.toBeInstanceOf(HttpError);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
