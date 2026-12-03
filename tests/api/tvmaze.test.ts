import { describe, expect, it } from 'vitest';
import { TvmazeProvider } from '../../src/api/tvmaze.js';
import { mockFetch } from './helpers.js';

describe('TvmazeProvider', () => {
  it('est toujours configuré (pas de clé)', () => {
    expect(new TvmazeProvider().isConfigured()).toBe(true);
  });

  it('cherche une série et nettoie le résumé HTML', async () => {
    const fetch = mockFetch([
      {
        body: [
          {
            score: 1,
            show: {
              id: 82,
              name: 'Game of Thrones',
              premiered: '2011-04-17',
              summary: '<p>Nine <b>noble</b> families…</p>',
              image: { medium: 'https://img/1.jpg' },
            },
          },
        ],
      },
    ]);
    const tvmaze = new TvmazeProvider({ fetch });

    const matches = await tvmaze.search({ title: 'Game of Thrones', kind: 'episode' });

    expect(matches).toEqual([
      {
        provider: 'tvmaze',
        id: '82',
        title: 'Game of Thrones',
        year: 2011,
        type: 'series',
        overview: 'Nine noble families…',
        posterUrl: 'https://img/1.jpg',
      },
    ]);
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.tvmaze.com/search/shows?q=Game%20of%20Thrones');
  });

  it('privilégie l\'année demandée quand elle existe', async () => {
    const fetch = mockFetch([
      {
        body: [
          { score: 1, show: { id: 1, name: 'Show', premiered: '1990-01-01' } },
          { score: 0.9, show: { id: 2, name: 'Show', premiered: '2019-05-01' } },
        ],
      },
    ]);
    const matches = await new TvmazeProvider({ fetch }).search({ title: 'Show', year: 2019, kind: 'episode' });
    expect(matches.map((m) => m.id)).toEqual(['2']);
  });

  it('lit un épisode, et renvoie null sur 404', async () => {
    const ok = mockFetch([{ body: { season: 1, number: 2, name: 'Pilot 2', airdate: '2011-04-24' } }]);
    expect(await new TvmazeProvider({ fetch: ok }).getEpisode('82', 1, 2)).toEqual({
      season: 1,
      episode: 2,
      title: 'Pilot 2',
      airDate: '2011-04-24',
    });

    const missing = mockFetch([{ status: 404, body: {} }]);
    expect(await new TvmazeProvider({ fetch: missing }).getEpisode('82', 1, 99)).toBeNull();
  });

  it('lit une série par id, null sur 404 et pour un film', async () => {
    const fetch = mockFetch([
      { body: { id: 82, name: 'Game of Thrones', premiered: '2011-04-17', summary: '<p>Neuf <b>familles</b></p>', image: { medium: 'https://img/1.jpg' } } },
      { status: 404, body: {} },
    ]);
    const tvmaze = new TvmazeProvider({ fetch });

    expect(await tvmaze.getById('82', 'series')).toEqual({
      provider: 'tvmaze',
      id: '82',
      title: 'Game of Thrones',
      year: 2011,
      type: 'series',
      overview: 'Neuf familles',
      posterUrl: 'https://img/1.jpg',
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.tvmaze.com/shows/82');
    expect(await tvmaze.getById('99999999', 'series')).toBeNull();
    expect(await tvmaze.getById('82', 'movie')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('getById refuse un id non numérique sans appeler le réseau', async () => {
    const fetch = mockFetch([]);
    expect(await new TvmazeProvider({ fetch }).getById('82/episodes', 'series')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
