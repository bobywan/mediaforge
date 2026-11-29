import { describe, expect, it, vi } from 'vitest';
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
    expect(registry.forKind('episode').map((p) => p.id)).toEqual(['tmdb', 'tvmaze']);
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

describe('ProviderRegistry : diagnostic des fournisseurs', () => {
  const fake = (id: 'tmdb' | 'tvmaze', search: MetadataProvider['search']): MetadataProvider => ({
    id,
    label: id,
    isConfigured: () => true,
    supports: () => true,
    search,
  });
  const hit = [{ provider: 'tvmaze' as const, id: '1', title: 'X', type: 'series' as const }];

  it('mode auto : un échec avalé est journalisé et mémorisé (dernière erreur, date, dernier succès)', async () => {
    const warn = vi.fn();
    const registry = new ProviderRegistry(
      [fake('tmdb', async () => { throw new Error('HTTP 503 sur api.themoviedb.org'); }), fake('tvmaze', async () => hit)],
      { warn },
    );
    expect(registry.healthOf('tmdb')).toEqual({ lastError: null, lastErrorAt: null, lastOkAt: null });
    const before = Date.now();
    const res = await registry.searchAutoDetailed({ title: 'X', kind: 'episode' });
    expect(res.provider).toBe('tvmaze'); // l'échec reste invisible dans le résultat…
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ provider: 'tmdb', err: expect.any(Error) }), expect.any(String)); // …mais pas dans les logs
    expect(registry.healthOf('tmdb')).toMatchObject({ lastError: 'HTTP 503 sur api.themoviedb.org', lastOkAt: null });
    expect(registry.healthOf('tmdb').lastErrorAt).toBeGreaterThanOrEqual(before);
    expect(registry.healthOf('tvmaze')).toMatchObject({ lastError: null, lastErrorAt: null });
    expect(registry.healthOf('tvmaze').lastOkAt).toBeGreaterThanOrEqual(before);
  });

  it('un succès ultérieur n’efface pas la dernière erreur mais renseigne lastOkAt', async () => {
    let fail = true;
    const registry = new ProviderRegistry([fake('tvmaze', async () => { if (fail) throw new Error('boom'); return []; })]);
    await registry.searchAutoDetailed({ title: 'X', kind: 'episode' });
    fail = false;
    await registry.searchAutoDetailed({ title: 'X', kind: 'episode' });
    const h = registry.healthOf('tvmaze');
    expect(h.lastError).toBe('boom');
    expect(h.lastOkAt).toBeGreaterThanOrEqual(h.lastErrorAt!);
  });
});
