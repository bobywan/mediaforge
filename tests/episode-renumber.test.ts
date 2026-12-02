import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { EpisodeDetails, MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { matchFilename } from '../src/server/matchService.js';
import { planFiles } from '../src/server/planService.js';

function fake(id: ProviderId, extra: Partial<MetadataProvider>): MetadataProvider {
  return {
    id,
    label: id,
    isConfigured: () => true,
    supports: () => true,
    search: async () => [{ provider: id, id: `${id}-1`, title: 'Jujutsu Kaisen', type: 'series' }],
    ...extra,
  };
}

/** TMDb : une seule saison (la saison 2 n'existe pas). TVmaze : saisons découpées, titres anglais. */
function registry(season1: EpisodeDetails[]) {
  return new ProviderRegistry([
    fake('tmdb', { getEpisode: async () => null, getSeason: async () => season1 }),
    fake('tvmaze', {
      getEpisode: async (_id, season, episode) => ({ season, episode, title: `English ${episode}`, airDate: episode === 1 ? '2023-07-06' : '2023-07-13' }),
    }),
  ]);
}
const ep = (episode: number, airDate: string, title = `Titre ${episode}`): EpisodeDetails => ({ season: 1, episode, airDate, title });
const season1 = [ep(24, '2021-03-27'), ep(25, '2023-07-06'), ep(26, '2023-07-13')];

describe('renumérotation selon TMDb', () => {
  it('convertit 2x01 en 1x25 avec le titre TMDb, et la proposition est à vérifier', async () => {
    const { items } = await planFiles(registry(season1), loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: tmpdir() }), ['Show/Jujutsu Kaisen S02E01.mkv'], 'auto', { warn: () => {} });
    expect(items[0]?.destination).toBe('Show/Jujutsu Kaisen - 1x25 - Titre 25.mkv');
    expect(items[0]?.status).toBe('review');
  });

  it('convertit un fichier double', async () => {
    const out = await matchFilename(registry(season1), 'Jujutsu Kaisen S02E01E02.mkv');
    expect(out.episodes.map((e) => [e.season, e.episode])).toEqual([[1, 25], [1, 26]]);
  });

  it("tolère un jour d'écart de date", async () => {
    const out = await matchFilename(registry([ep(25, '2023-07-07')]), 'Jujutsu Kaisen S02E01.mkv');
    expect(out.episodes[0]?.episode).toBe(25);
  });

  it('garde 2x01 si la date est ambiguë ou absente', async () => {
    for (const list of [[ep(25, '2023-07-06'), ep(26, '2023-07-06')], [ep(25, '2020-01-01')]]) {
      const out = await matchFilename(registry(list), 'Jujutsu Kaisen S02E01.mkv');
      expect(out.episodes).toMatchObject([{ season: 2, episode: 1, title: 'English 1' }]);
      expect(out.renumbered).toBeUndefined();
    }
  });
});
