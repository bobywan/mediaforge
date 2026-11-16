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

describe('fetchJson : erreurs HTTP', () => {
  const failing = (status: number, body: string) => vi.fn(async () => new Response(body, { status }));

  it('retire apikey et api_key de l\'URL de l\'erreur mais garde les autres paramètres', async () => {
    for (const key of ['apikey', 'api_key']) {
      const fetch = failing(404, 'x');
      const err = (await fetchJson(`https://x.test/a?q=a+b&${key}=SECRET&y=1`, { fetch }).catch((e: unknown) => e)) as HttpError;
      expect(err.url).toBe('https://x.test/a?q=a+b&y=1');
      expect(err.message).not.toContain('SECRET');
    }
  });

  it('conserve le début du corps (200 caractères) et ne plante pas si le corps est illisible', async () => {
    const long = (await fetchJson('https://x.test/a', { fetch: failing(401, 'é'.repeat(500)) }).catch((e: unknown) => e)) as HttpError;
    expect(long.body).toBe('é'.repeat(200));

    const broken = vi.fn(async () => {
      const res = new Response('x', { status: 404 });
      vi.spyOn(res, 'text').mockRejectedValue(new Error('boom'));
      return res;
    });
    await expect(fetchJson('https://x.test/a', { fetch: broken })).rejects.toMatchObject({ status: 404, body: '' });
  });

  it('les nouvelles tentatives sur 5xx fonctionnent toujours avec un corps d\'erreur, et l\'URL finale reste expurgée', async () => {
    const fetch = vi.fn(async () => new Response('down', { status: 503 }));
    const err = (await fetchJson('https://x.test/a?api_key=SECRET', { fetch, retryDelayMs: 1 }).catch((e: unknown) => e)) as HttpError;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(err.url).not.toContain('SECRET');
    expect(err.body).toBe('down');
  });

  it('une réponse 200 n\'est pas affectée et la vraie requête garde la clé', async () => {
    const fetch = mockFetch([{ body: { a: 1 } }]);
    expect(await fetchJson('https://x.test/a?api_key=SECRET', { fetch })).toEqual({ a: 1 });
    expect(String(fetch.mock.calls[0]?.[0])).toContain('api_key=SECRET');
  });
});

