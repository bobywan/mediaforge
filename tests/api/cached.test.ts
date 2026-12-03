import { describe, expect, it, vi } from 'vitest';
import { ApiCache } from '../../src/api/cache.js';
import { CachedProvider } from '../../src/api/cached.js';
import type { MediaMatch, MetadataProvider } from '../../src/api/provider.js';

const DAY = 24 * 3600_000;
const match: MediaMatch = { provider: 'tvmaze', id: '1', title: 'Arcane', type: 'series' };

function setup(overrides: Partial<MetadataProvider> = {}) {
  let now = 1_000_000;
  const cache = new ApiCache(':memory:', () => now);
  const search = vi.fn(async () => [match]);
  const getEpisode = vi.fn(async (_id: string, season: number, episode: number) => ({ season, episode }));
  const inner: MetadataProvider = {
    id: 'tvmaze',
    label: 'TVmaze',
    isConfigured: () => true,
    supports: () => true,
    search,
    getEpisode,
    ...overrides,
  };
  return { cache, search, getEpisode, provider: new CachedProvider(inner, cache), advance: (ms: number) => (now += ms) };
}

describe('CachedProvider', () => {
  it('ne rappelle pas le fournisseur sur un cache hit (clé normalisée)', async () => {
    const { provider, search } = setup();
    const first = await provider.search({ title: 'Arcane', kind: 'episode' });
    const second = await provider.search({ title: '  ARCANE ', kind: 'episode' });
    expect(second).toEqual(first);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('distingue le type de média et l\'année', async () => {
    const { provider, search } = setup();
    await provider.search({ title: 'Arcane', kind: 'episode' });
    await provider.search({ title: 'Arcane', kind: 'anime' });
    await provider.search({ title: 'Arcane', kind: 'episode', year: 2021 });
    expect(search).toHaveBeenCalledTimes(3);
  });

  it('expire un résultat non vide après 30 jours', async () => {
    const { provider, search, advance } = setup();
    await provider.search({ title: 'Arcane', kind: 'episode' });
    advance(30 * DAY - 1);
    await provider.search({ title: 'Arcane', kind: 'episode' });
    expect(search).toHaveBeenCalledTimes(1);
    advance(1);
    await provider.search({ title: 'Arcane', kind: 'episode' });
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('expire un résultat vide après 24 h', async () => {
    const empty = vi.fn(async () => []);
    const { provider, advance } = setup({ search: empty });
    await provider.search({ title: 'Rien', kind: 'episode' });
    advance(DAY - 1);
    await provider.search({ title: 'Rien', kind: 'episode' });
    expect(empty).toHaveBeenCalledTimes(1);
    advance(1);
    await provider.search({ title: 'Rien', kind: 'episode' });
    expect(empty).toHaveBeenCalledTimes(2);
  });

  it('met en cache getEpisode, y compris null (24 h)', async () => {
    const missing = vi.fn(async () => null);
    const { provider, advance } = setup({ getEpisode: missing });
    expect(await provider.getEpisode?.('1', 1, 2)).toBeNull();
    expect(await provider.getEpisode?.('1', 1, 2)).toBeNull();
    expect(missing).toHaveBeenCalledTimes(1);
    advance(DAY);
    await provider.getEpisode?.('1', 1, 2);
    expect(missing).toHaveBeenCalledTimes(2);
  });

  it('ne met jamais une erreur en cache', async () => {
    const search = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue([match]);
    const { provider } = setup({ search });
    await expect(provider.search({ title: 'Arcane', kind: 'episode' })).rejects.toThrow('boom');
    expect(await provider.search({ title: 'Arcane', kind: 'episode' })).toEqual([match]);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('fusionne les requêtes identiques en cours', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const search = vi.fn(async () => {
      await gate;
      return [match];
    });
    const { provider } = setup({ search });
    const q = { title: 'Arcane', kind: 'episode' as const };
    const all = Promise.all([provider.search(q), provider.search(q), provider.search(q)]);
    release();
    expect(await all).toEqual([[match], [match], [match]]);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('reste compatible avec le fournisseur enveloppé', () => {
    const { provider } = setup({ isConfigured: () => false, supports: (k) => k === 'anime' });
    expect(provider).toMatchObject({ id: 'tvmaze', label: 'TVmaze' });
    expect(provider.isConfigured()).toBe(false);
    expect(provider.supports('anime')).toBe(true);
    expect(provider.supports('movie')).toBe(false);
  });

  it('met en cache getById par id et type, y compris null (24 h)', async () => {
    const getById = vi.fn(async (): Promise<MediaMatch | null> => match);
    const { provider } = setup({ getById });
    expect(await provider.getById?.('1', 'series')).toEqual(match);
    expect(await provider.getById?.('1', 'series')).toEqual(match);
    expect(getById).toHaveBeenCalledTimes(1);
    await provider.getById?.('1', 'movie');
    expect(getById).toHaveBeenCalledTimes(2);

    const missing = vi.fn(async () => null);
    const { provider: other, advance } = setup({ getById: missing });
    expect(await other.getById?.('9', 'series')).toBeNull();
    expect(await other.getById?.('9', 'series')).toBeNull();
    expect(missing).toHaveBeenCalledTimes(1);
    advance(DAY);
    await other.getById?.('9', 'series');
    expect(missing).toHaveBeenCalledTimes(2);
  });

  it('n\'expose pas getById si le fournisseur n\'en a pas', () => {
    expect(setup().provider.getById).toBeUndefined();
  });

  it('n\'expose pas getEpisode si le fournisseur n\'en a pas', () => {
    const { provider } = setup({ getEpisode: undefined });
    expect(provider.getEpisode).toBeUndefined();
  });

  it('vider le cache force de nouveaux appels', async () => {
    const { provider, search, cache } = setup();
    await provider.search({ title: 'Arcane', kind: 'episode' });
    expect(cache.clear()).toBe(1);
    await provider.search({ title: 'Arcane', kind: 'episode' });
    expect(search).toHaveBeenCalledTimes(2);
  });
});

describe('CachedProvider : cas limites', () => {
  const q = { title: 'Arcane', kind: 'episode' as const };

  it('isole les entrées par variante (ex. langue TMDb)', async () => {
    const cache = new ApiCache(':memory:');
    const search = vi.fn(async () => [match]);
    const inner: MetadataProvider = { id: 'tvmaze', label: 'T', isConfigured: () => true, supports: () => true, search };
    await new CachedProvider(inner, cache, 'fr-FR').search(q);
    await new CachedProvider(inner, cache, 'en-US').search(q);
    await new CachedProvider(inner, cache, 'fr-FR').search(q);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('distingue getEpisode par série, saison et épisode', async () => {
    const { provider, getEpisode } = setup();
    await provider.getEpisode?.('1', 1, 2);
    await provider.getEpisode?.('2', 1, 2);
    await provider.getEpisode?.('1', 2, 2);
    await provider.getEpisode?.('1', 1, 3);
    expect(getEpisode).toHaveBeenCalledTimes(4);
  });

  it('un échec de cache.set ne fait pas échouer la recherche', async () => {
    const { provider, cache } = setup();
    vi.spyOn(cache, 'set').mockImplementation(() => {
      throw new Error('disk full');
    });
    await expect(provider.search(q)).resolves.toEqual([match]);
  });

  it('une erreur partagée par des appels concurrents n\'est pas gardée en mémoire', async () => {
    let fail!: (e: Error) => void;
    const search = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
      .mockResolvedValue([match]);
    const { provider } = setup({ search });
    const both = Promise.allSettled([provider.search(q), provider.search(q)]);
    fail(new Error('boom'));
    expect((await both).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(await provider.search(q)).toEqual([match]);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('un cache illisible (get qui lève) ne casse pas la recherche', async () => {
    const { provider, cache } = setup();
    vi.spyOn(cache, 'get').mockImplementation(() => {
      throw new Error('db closed');
    });
    await expect(provider.search(q)).resolves.toEqual([match]);
  });
});
