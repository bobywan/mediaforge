import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MetadataProvider, ProviderId, SearchQuery } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { planFiles } from '../src/server/planService.js';

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'mf-year-'));
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** Deux séries au même titre ; le fournisseur ne filtre pas par année : seul le classement les départage. */
function registry(queries: SearchQuery[]): ProviderRegistry {
  const make = (id: ProviderId): MetadataProvider => ({
    id,
    label: id,
    isConfigured: () => id === 'tmdb',
    supports: () => true,
    search: async (q) => {
      queries.push(q);
      return [
        { provider: id, id: 'a', title: 'Les Tortues Ninja', year: 1987, type: 'series' },
        { provider: id, id: 'b', title: 'Les Tortues Ninja', year: 2003, type: 'series' },
      ];
    },
  });
  return new ProviderRegistry((['tmdb', 'tvmaze', 'anidb', 'omdb'] as const).map(make));
}

/** Comme TMDb : une recherche avec année ne renvoie que les séries de cette année. */
function strictRegistry(queries: SearchQuery[]): ProviderRegistry {
  const make = (id: ProviderId): MetadataProvider => ({
    id,
    label: id,
    isConfigured: () => id === 'tmdb',
    supports: () => true,
    search: async (q) => {
      queries.push(q);
      return q.year && q.year !== 2009 ? [] : [{ provider: id, id: 's', title: 'Show', year: 2009, type: 'series' as const }];
    },
  });
  return new ProviderRegistry((['tmdb', 'tvmaze', 'anidb', 'omdb'] as const).map(make));
}

describe("année du dossier fausse : une seule recherche de repli sans année", () => {
  const plan = async (files: string[], queries: SearchQuery[]) =>
    (await planFiles(strictRegistry(queries), loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }), files, 'auto', { warn: () => {} })).items;

  it('dossier « Show 2010 » pour une série de 2009 : trouvée au 2e essai, mis en cache pour les autres épisodes', async () => {
    const queries: SearchQuery[] = [];
    const items = await plan(['Series/Show 2010/Show - S01E01.mkv', 'Series/Show 2010/Show - S01E02.mkv'], queries);
    expect(items.map((i) => i.match?.id)).toEqual(['s', 's']);
    expect(queries.map((q) => q.year)).toEqual([2010, undefined]);
  });

  it('l’année du nom de fichier garde le comportement actuel : pas de repli', async () => {
    const queries: SearchQuery[] = [];
    const [item] = await plan(['Series/Show 2009/Show (2010) - S01E01.mkv'], queries);
    expect(item?.match).toBeUndefined();
    expect(queries.map((q) => q.year)).toEqual([2010]);
  });
});

describe("l'année du dossier sert d'indice quand le nom du fichier n'en a pas", () => {
  const plan = async (files: string[], queries: SearchQuery[] = []) =>
    (await planFiles(registry(queries), loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }), files, 'auto', { warn: () => {} })).items;

  it('deux dossiers du même titre sont départagés par leur année', async () => {
    const items = await plan([
      'Series/Les Tortues Ninja 2003/Season 01/Les Tortues Ninja - S01E01.mkv',
      'Series/Les Tortues Ninja (1987)/Season 01/Les Tortues Ninja - S01E01.mkv',
    ]);
    expect(items.map((i) => [i.match?.id, i.match?.year])).toEqual([['b', 2003], ['a', 1987]]);
  });

  it('l’année du nom de fichier l’emporte ; sans année nulle part, la requête n’en porte pas', async () => {
    const queries: SearchQuery[] = [];
    const [byFile] = await plan(['Series/Les Tortues Ninja 2003/Les Tortues Ninja (1987) - S01E01.mkv'], queries);
    expect(byFile?.match?.id).toBe('a');
    expect(queries.map((q) => q.year)).toEqual([1987]);
    queries.length = 0;
    await plan(['Series/Les Tortues Ninja/Les Tortues Ninja - S01E01.mkv', 'Les Tortues Ninja - S01E02.mkv'], queries);
    expect(queries.map((q) => q.year)).toEqual([undefined]); // une seule recherche : le cache sert le 2e fichier
  });
});
