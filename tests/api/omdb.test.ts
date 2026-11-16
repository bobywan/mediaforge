import { describe, expect, it, vi } from 'vitest';
import { ApiCache } from '../../src/api/cache.js';
import { CachedProvider } from '../../src/api/cached.js';
import { OmdbProvider } from '../../src/api/omdb.js';
import { ProviderNotConfiguredError, QuotaExceededError } from '../../src/api/provider.js';
import { DailyQuota } from '../../src/api/quota.js';
import { ProviderRegistry } from '../../src/api/registry.js';
import { loadConfig } from '../../src/config/env.js';
import { buildApp } from '../../src/server/app.js';
import { mockFetch } from './helpers.js';

const HIT = { Response: 'True', Search: [{ Title: 'Inception', Year: '2010', imdbID: 'tt1375666', Type: 'movie', Poster: 'N/A' }] };
const LIMIT_BODY = { Response: 'False', Error: 'Request limit reached!' };
const DAY = 24 * 3600_000;
const query = { title: 'Inception', kind: 'movie' } as const;

function setup(opts: { limit?: number; responses?: Parameters<typeof mockFetch>[0]; db?: ApiCache['db'] } = {}) {
  let now = Date.UTC(2026, 0, 1, 12);
  const cache = new ApiCache(':memory:');
  const fetch = mockFetch(opts.responses ?? Array.from({ length: 10 }, () => ({ body: HIT })));
  const make = (db = opts.db ?? cache.db) =>
    new OmdbProvider({ apiKey: 'SECRET', dailyLimit: opts.limit ?? 3, db, fetch, now: () => now });
  return { cache, fetch, make, provider: make(), setNow: (v: number) => (now = v), now: () => now };
}

describe('OmdbProvider', () => {
  it('cherche un film, filtre le type et l\'année, et ignore les types non supportés', async () => {
    const { provider, fetch } = setup({
      responses: [
        {
          body: {
            Response: 'True',
            Search: [
              { Title: 'Inception', Year: '2010', imdbID: 'tt1375666', Type: 'movie', Poster: 'https://img/p.jpg' },
              { Title: 'Some Game', Year: '2012', imdbID: 'tt2', Type: 'game', Poster: 'N/A' },
              { Title: 'Show', Year: '2011–2019', imdbID: 'tt3', Type: 'series', Poster: 'N/A' },
            ],
          },
        },
      ],
    });

    const matches = await provider.search({ title: 'Inception', year: 2010, kind: 'movie' });

    expect(matches).toEqual([
      { provider: 'omdb', id: 'tt1375666', title: 'Inception', year: 2010, type: 'movie', posterUrl: 'https://img/p.jpg' },
      { provider: 'omdb', id: 'tt3', title: 'Show', year: 2011, type: 'series' },
    ]);
    const url = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({ apikey: 'SECRET', s: 'Inception', type: 'movie', y: '2010' });
  });

  it('renvoie [] quand rien n\'est trouvé, et lève une erreur claire sur une clé invalide', async () => {
    const { provider } = setup({
      responses: [
        { body: { Response: 'False', Error: 'Movie not found!' } },
        { status: 401, body: { Response: 'False', Error: 'Invalid API key!' } },
      ],
    });
    expect(await provider.search(query)).toEqual([]);
    const err = await provider.search(query).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(QuotaExceededError);
    expect(provider.isConfigured()).toBe(true); // une clé invalide ne met pas en pause
  });

  it('n\'expose pas la clé API dans l\'erreur HTTP', async () => {
    const { provider } = setup({ responses: [{ status: 404, body: {} }] });
    const err = (await provider.search(query).catch((e: unknown) => e)) as { url: string };
    expect(err.url).not.toContain('SECRET');
  });

  it('est non configuré sans clé', async () => {
    const provider = new OmdbProvider();
    expect(provider.isConfigured()).toBe(false);
    await expect(provider.search(query)).rejects.toBeInstanceOf(ProviderNotConfiguredError);
  });

  describe('quota quotidien', () => {
    it('compte chaque requête réelle', async () => {
      const { provider, fetch } = setup();
      await provider.search(query);
      await provider.search({ title: 'Autre', kind: 'movie' });
      expect(provider.quota.used()).toBe(2);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('ne compte pas les hits du cache', async () => {
      const { provider, fetch, cache } = setup();
      const cached = new CachedProvider(provider, cache);
      await cached.search(query);
      await cached.search(query);
      await cached.search({ title: ' INCEPTION ', kind: 'movie' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(provider.quota.used()).toBe(1);
    });

    it('met OMDb en pause à la limite, sans plus aucun appel réseau', async () => {
      const { provider, fetch } = setup({ limit: 2 });
      await provider.search(query);
      expect(provider.isConfigured()).toBe(true);
      await provider.search(query);
      expect(provider.isConfigured()).toBe(false);

      await expect(provider.search(query)).rejects.toBeInstanceOf(QuotaExceededError);
      await expect(provider.search(query)).rejects.toThrow(/quota.*OMDb|OMDb.*quota/i);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('repart à zéro à minuit UTC', async () => {
      const { provider, fetch, setNow } = setup({ limit: 1 });
      await provider.search(query);
      expect(provider.isConfigured()).toBe(false);

      setNow(Date.UTC(2026, 0, 1, 23, 59, 59));
      expect(provider.isConfigured()).toBe(false);

      setNow(Date.UTC(2026, 0, 2, 0, 0, 0));
      expect(provider.isConfigured()).toBe(true);
      await provider.search(query);
      expect(provider.quota.used()).toBe(1);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('persiste le compteur dans la base (survit à un redémarrage)', async () => {
      const { provider, make } = setup({ limit: 2 });
      await provider.search(query);
      await provider.search(query);

      const restarted = make();
      expect(restarted.isConfigured()).toBe(false);
      expect(restarted.quota.used()).toBe(2);
    });

    it('ne perd pas le compteur quand le cache est vidé', async () => {
      const { provider, cache } = setup({ limit: 1 });
      await provider.search(query);
      cache.clear();
      expect(provider.isConfigured()).toBe(false);
    });

    it('un « Request limit reached! » (HTTP 200) met en pause jusqu\'au lendemain', async () => {
      const { provider, fetch, setNow } = setup({ limit: 1000, responses: [{ body: LIMIT_BODY }, { body: HIT }] });
      await expect(provider.search(query)).rejects.toBeInstanceOf(QuotaExceededError);
      expect(provider.isConfigured()).toBe(false);
      await expect(provider.search(query)).rejects.toBeInstanceOf(QuotaExceededError);
      expect(fetch).toHaveBeenCalledTimes(1);

      setNow(Date.UTC(2026, 0, 2));
      expect(provider.isConfigured()).toBe(true);
      expect(await provider.search(query)).toHaveLength(1);
    });

    it('un « Request limit reached! » en HTTP 401 met aussi en pause', async () => {
      const { provider } = setup({ limit: 1000, responses: [{ status: 401, body: LIMIT_BODY }] });
      await expect(provider.search(query)).rejects.toBeInstanceOf(QuotaExceededError);
      expect(provider.isConfigured()).toBe(false);
    });

    it('ne rejoue pas une requête sur erreur 5xx (chaque tentative coûte du quota)', async () => {
      const { provider, fetch } = setup({ responses: [{ status: 503, body: {} }, { body: HIT }] });
      await expect(provider.search(query)).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(provider.quota.used()).toBe(1);
    });

    it('le jour suivant, un ancien jour persisté ne bloque pas', async () => {
      const { provider, make, setNow, now } = setup({ limit: 1 });
      await provider.search(query);
      setNow(now() + DAY);
      expect(make().isConfigured()).toBe(true);
    });
    it('des recherches concurrentes ne dépassent jamais la limite (le décompte est réservé avant l\'attente réseau)', async () => {
      const { provider, fetch } = setup({ limit: 2 });
      const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => provider.search({ title: `T${i}`, kind: 'movie' })));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof QuotaExceededError)).toHaveLength(4);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(provider.quota.used()).toBe(2);
    });

    it('une pause signalée par OMDb survit à un redémarrage le même jour', async () => {
      const { provider, make } = setup({ limit: 1000, responses: [{ body: LIMIT_BODY }] });
      await expect(provider.search(query)).rejects.toBeInstanceOf(QuotaExceededError);
      expect(make().isConfigured()).toBe(false);
    });

    it('une requête partie avant minuit et refusée après minuit ne bloque pas le nouveau jour', async () => {
      let now = Date.UTC(2026, 0, 1, 23, 59, 59);
      const cache = new ApiCache(':memory:');
      const fetch = vi.fn(async () => {
        now = Date.UTC(2026, 0, 2, 0, 0, 1); // minuit passe pendant la requête
        return new Response(JSON.stringify(LIMIT_BODY), { status: 200 });
      });
      const provider = new OmdbProvider({ apiKey: 'K', dailyLimit: 1000, db: cache.db, fetch, now: () => now });
      await expect(provider.search(query)).rejects.toBeInstanceOf(QuotaExceededError);
      expect(provider.isConfigured()).toBe(true);
    });

    it('DELETE /api/cache ne remet pas le compteur à zéro', async () => {
      const { provider, cache } = setup({ limit: 1 });
      await provider.search(query);
      const app = await buildApp({
        config: loadConfig({ LOG_LEVEL: 'silent' }),
        cache,
        registry: new ProviderRegistry([provider]),
      });
      try {
        expect((await app.inject({ method: 'DELETE', url: '/api/cache' })).statusCode).toBe(200);
        expect(provider.isConfigured()).toBe(false);
        expect(new DailyQuota('OMDb', 1, cache.db, () => Date.UTC(2026, 0, 1, 12)).used()).toBe(1);
      } finally {
        await app.close();
      }
    });
  });
});
