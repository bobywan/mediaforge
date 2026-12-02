import { describe, expect, it } from 'vitest';
import type { MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { matchFilename } from '../src/server/matchService.js';

function fake(id: ProviderId, getEpisode?: MetadataProvider['getEpisode'], name = 'Jujutsu Kaisen'): MetadataProvider {
  return {
    id,
    label: id,
    isConfigured: () => true,
    supports: () => true,
    search: async () => [{ provider: id, id: `${id}-1`, title: name, type: 'series' }],
    ...(getEpisode && { getEpisode }),
  };
}
const titled = (title: string): MetadataProvider['getEpisode'] => async (_id, season, episode) => ({ season, episode, title });

const run = async (providers: MetadataProvider[], file: string, requested = 'auto') =>
  matchFilename(new ProviderRegistry(providers), file, requested);

describe("repli pour le titre d'épisode", () => {
  const file = 'Jujutsu Kaisen S02E05.mkv';

  it("demande à TVmaze quand TMDb n'a pas la saison, sans changer la série retenue", async () => {
    const out = await run([fake('tmdb', async () => null), fake('tvmaze', titled('Premature Death'))], file);
    expect(out.provider).toBe('tmdb');
    expect(out.episodes).toEqual([{ season: 2, episode: 5, title: 'Premature Death' }]);
  });

  it('ignore un nom de remplissage « Épisode 5 »', async () => {
    const out = await run([fake('tmdb', titled('Épisode 5')), fake('tvmaze', titled('Premature Death'))], file);
    expect(out.episodes[0]?.title).toBe('Premature Death');
  });

  it("n'emprunte pas le titre d'une autre série", async () => {
    const out = await run([fake('tmdb', async () => null), fake('tvmaze', titled('Faux'), 'Naruto')], file);
    expect(out.episodes).toEqual([]);
  });

  it('respecte un fournisseur choisi à la main', async () => {
    const out = await run([fake('tmdb', async () => null), fake('tvmaze', titled('Faux'))], file, 'tmdb');
    expect(out.episodes).toEqual([]);
  });

  it('anime sans saison : cherche en saison 1, même si le fournisseur retenu (AniDB) ne donne pas les épisodes', async () => {
    const out = await run([fake('anidb'), fake('tmdb', titled('Ryomen Sukuna'))], '[Grp] Jujutsu Kaisen - 01.mkv');
    expect(out.provider).toBe('anidb');
    expect(out.episodes).toEqual([{ season: 1, episode: 1, title: 'Ryomen Sukuna' }]);
  });
});
