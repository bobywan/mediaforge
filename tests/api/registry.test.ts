import { describe, expect, it } from 'vitest';
import { OmdbProvider } from '../../src/api/omdb.js';
import type { MetadataProvider } from '../../src/api/provider.js';
import { createRegistry, ProviderRegistry } from '../../src/api/registry.js';
import { mockFetch } from './helpers.js';

describe('ProviderRegistry', () => {
  it('ignore les fournisseurs non configurés en mode auto', () => {
    const registry = createRegistry({});
    expect(registry.forKind('episode').map((p) => p.id)).toEqual(['tvmaze']);
    expect(registry.forKind('movie')).toEqual([]);
  });

  it('ajoute TMDb dès qu\'une clé est fournie', () => {
    const registry = createRegistry({ tmdbApiKey: 'KEY' });
    expect(registry.forKind('movie').map((p) => p.id)).toEqual(['tmdb']);
    expect(registry.forKind('episode').map((p) => p.id)).toEqual(['tvmaze', 'tmdb']);
  });

  it('expose les quatre fournisseurs', () => {
    expect(createRegistry().providers.map((p) => p.id)).toEqual(['tmdb', 'tvmaze', 'anidb', 'omdb']);
  });

  it('n\'active AniDB que si le client est défini', () => {
    expect(createRegistry({}).forKind('anime').map((p) => p.id)).toEqual(['tvmaze']);
    const registry = createRegistry({ anidbClient: 'mediaforgeboby', anidbClientVersion: '1', dataDir: './data' });
    expect(registry.forKind('anime').map((p) => p.id)).toEqual(['anidb', 'tvmaze']);
  });
});

describe('ProviderRegistry : OMDb en pause', () => {
  const tmdb = (matches: Awaited<ReturnType<MetadataProvider['search']>>): MetadataProvider => ({
    id: 'tmdb',
    label: 'TMDb',
    isConfigured: () => true,
    supports: () => true,
    search: async () => matches,
  });
  const limited = (responses: Parameters<typeof mockFetch>[0]) =>
    new OmdbProvider({ apiKey: 'K', dailyLimit: 1, fetch: mockFetch(responses) });
  const hit = { Response: 'True', Search: [{ Title: 'X', Year: '2000', imdbID: 'tt1', Type: 'movie' }] };

  it('le mode auto écarte OMDb une fois le quota atteint et passe aux autres', async () => {
    const omdb = limited([{ body: hit }]);
    const other = tmdb([{ provider: 'tmdb', id: '1', title: 'X', type: 'movie' }]);
    const registry = new ProviderRegistry([other, omdb]);
    await omdb.search({ title: 'X', kind: 'movie' }); // consomme l'unique requête du jour

    expect(registry.forKind('movie').map((p) => p.id)).toEqual(['tmdb']);
    const res = await registry.searchAutoDetailed({ title: 'X', kind: 'movie' });
    expect(res.provider).toBe('tmdb');
  });

  it('une erreur de quota en cours de route ne fait pas planter le mode auto', async () => {
    const omdb = limited([{ body: { Response: 'False', Error: 'Request limit reached!' } }]);
    const registry = new ProviderRegistry([tmdb([]), omdb]);

    await expect(registry.searchAutoDetailed({ title: 'X', kind: 'movie' })).resolves.toEqual({
      provider: null,
      matches: [],
      failed: true,
    });
    expect(omdb.isConfigured()).toBe(false);
    expect(registry.forKind('movie').map((p) => p.id)).toEqual(['tmdb']);
  });
});
