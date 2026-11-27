import { describe, expect, it } from 'vitest';
import { ProviderNotConfiguredError } from '../../src/api/provider.js';
import { TmdbProvider } from '../../src/api/tmdb.js';
import { mockFetch } from './helpers.js';

describe('TmdbProvider', () => {
  it('n\'est pas configuré sans clé et refuse de chercher', async () => {
    const tmdb = new TmdbProvider();
    expect(tmdb.isConfigured()).toBe(false);
    await expect(tmdb.search({ title: 'x', kind: 'movie' })).rejects.toBeInstanceOf(ProviderNotConfiguredError);
  });

  it('cherche un film avec la clé v3 et convertit le résultat', async () => {
    const fetch = mockFetch([
      {
        body: {
          results: [
            {
              id: 603,
              title: 'Matrix',
              original_title: 'The Matrix',
              original_language: 'EN',
              release_date: '1999-03-30',
              overview: 'Neo…',
              poster_path: '/p.jpg',
            },
          ],
        },
      },
    ]);
    const tmdb = new TmdbProvider({ apiKey: 'KEY', language: 'fr-FR', fetch });

    const matches = await tmdb.search({ title: 'The Matrix', year: 1999, kind: 'movie' });

    expect(matches).toEqual([
      {
        provider: 'tmdb',
        id: '603',
        title: 'Matrix',
        originalTitle: 'The Matrix',
        originalLanguage: 'en',
        year: 1999,
        type: 'movie',
        overview: 'Neo…',
        posterUrl: 'https://image.tmdb.org/t/p/w342/p.jpg',
      },
    ]);
    const url = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/3/search/movie');
    expect(url.searchParams.get('api_key')).toBe('KEY');
    expect(url.searchParams.get('year')).toBe('1999');
    expect(url.searchParams.get('language')).toBe('fr-FR');
  });

  it('utilise le jeton v4 en Bearer plutôt que la clé v3', async () => {
    const fetch = mockFetch([{ body: { results: [] } }]);
    const tmdb = new TmdbProvider({ apiKey: 'KEY', readToken: 'TOKEN', fetch });
    await tmdb.search({ title: 'x', kind: 'episode' });

    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(new URL(String(url)).searchParams.has('api_key')).toBe(false);
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer TOKEN');
    expect(new URL(String(url)).pathname).toBe('/3/search/tv');
  });

  it('filtre les personnes en recherche multi', async () => {
    const fetch = mockFetch([
      {
        body: {
          results: [
            { id: 1, media_type: 'person', name: 'Someone' },
            { id: 2, media_type: 'tv', name: 'Show', first_air_date: '2020-01-01' },
          ],
        },
      },
    ]);
    const tmdb = new TmdbProvider({ apiKey: 'KEY', fetch });
    const matches = await tmdb.search({ title: 'x', kind: 'unknown' });
    expect(matches.map((m) => m.id)).toEqual(['2']);
  });

  it('renvoie null pour un épisode introuvable', async () => {
    const fetch = mockFetch([{ status: 404, body: {} }]);
    const tmdb = new TmdbProvider({ apiKey: 'KEY', fetch });
    expect(await tmdb.getEpisode('1', 1, 99)).toBeNull();
  });
});
