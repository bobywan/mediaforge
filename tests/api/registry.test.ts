import { describe, expect, it, vi } from 'vitest';
import type { MetadataProvider } from '../../src/api/provider.js';
import { createRegistry, ProviderRegistry } from '../../src/api/registry.js';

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

  it('expose les deux fournisseurs', () => {
    expect(createRegistry().providers.map((p) => p.id)).toEqual(['tmdb', 'tvmaze']);
  });

  it('anime : TMDb puis TVmaze', () => {
    expect(createRegistry({}).forKind('anime').map((p) => p.id)).toEqual(['tvmaze']);
    expect(createRegistry({ tmdbApiKey: 'KEY' }).forKind('anime').map((p) => p.id)).toEqual(['tmdb', 'tvmaze']);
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
