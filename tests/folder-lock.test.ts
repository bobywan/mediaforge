import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { MediaMatch, MetadataProvider } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import type { ScoredMatch } from '../src/core/matcher.js';
import { LibraryIndex } from '../src/server/libraryIndex.js';
import { matchFilename } from '../src/server/matchService.js';
import { planFiles } from '../src/server/planService.js';

const config = loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: tmpdir() });
const log = { warn: () => {} };
const alpha: MediaMatch = { provider: 'tmdb', id: 'alpha', title: 'Alpha Show', type: 'series' };
const beta: MediaMatch = { provider: 'tmdb', id: 'beta', title: 'Beta Show', type: 'series' };

/** Fournisseur factice : la série trouvée dépend du titre cherché (comme un mauvais homonyme sur un seul fichier). */
function registry() {
  const searched: string[] = [];
  const tmdb: MetadataProvider = {
    id: 'tmdb',
    label: 'tmdb',
    isConfigured: () => true,
    supports: () => true,
    search: async (q) => {
      searched.push(q.title);
      return [/beta/i.test(q.title) ? beta : alpha];
    },
    getEpisode: async (_id, season, episode) => ({ season, episode, title: `Titre ${episode}` }),
  };
  return { reg: new ProviderRegistry([tmdb]), searched };
}

describe('verrou de série par dossier de carte', () => {
  it('deux épisodes du même dossier finissent sur la même série, même si le second seul tomberait ailleurs', async () => {
    const files = ['Series/Show/Alpha Show S01E01.mkv', 'Series/Show/Beta Show S01E02.mkv'];
    const alone = await planFiles(registry().reg, config, [files[1]!], 'auto', log);
    expect(alone.items[0]?.match?.id).toBe('beta');
    const { items } = await planFiles(registry().reg, config, files, 'auto', log);
    expect(items.map((i) => i.source)).toEqual(files);
    expect(items.map((i) => i.match?.id)).toEqual(['alpha', 'alpha']);
  });

  it('un verrou venu de lockOf est utilisé sans aucune recherche', async () => {
    const { reg, searched } = registry();
    const lock: ScoredMatch = { ...beta, score: 0.9 };
    const { items } = await planFiles(reg, config, ['Series/Show/Alpha Show S01E01.mkv', 'Series/Show/Alpha Show S01E02.mkv'], 'auto', log, undefined, (f) => (f === 'Series/Show' ? lock : undefined));
    expect(items.map((i) => i.match?.id)).toEqual(['beta', 'beta']);
    expect(searched).toEqual([]);
  });

  it('pas de verrou hors carte (fichiers à la racine), pour un fichier sans numéro d’épisode, ni hors mode auto', async () => {
    const root = await planFiles(registry().reg, config, ['Alpha Show S01E01.mkv', 'Beta Show S01E02.mkv'], 'auto', log);
    expect(root.items.map((i) => i.match?.id)).toEqual(['alpha', 'beta']);
    const noEp = await planFiles(registry().reg, config, ['Series/Show/Alpha Show S01E01.mkv', 'Series/Show/Beta Show.mkv'], 'auto', log);
    expect(noEp.items.map((i) => i.match?.id)).toEqual(['alpha', 'beta']);
    const manual = await planFiles(registry().reg, config, ['Series/Show/Alpha Show S01E01.mkv', 'Series/Show/Beta Show S01E02.mkv'], 'tmdb', log);
    expect(manual.items.map((i) => i.match?.id)).toEqual(['alpha', 'beta']);
  });

  it('une carte déjà connue de lockOf ne touche pas une autre carte', async () => {
    const lock: ScoredMatch = { ...alpha, score: 0.9 };
    const { items } = await planFiles(registry().reg, config, ['Series/A/Beta Show S01E01.mkv', 'Series/B/Beta Show S01E01.mkv'], 'auto', log, undefined, (f) => (f === 'Series/A' ? lock : undefined));
    expect(items.map((i) => i.match?.id)).toEqual(['alpha', 'beta']);
  });
});

describe('matchFilename forcé', () => {
  it('conserve le score fourni, et vaut 1 sans score', async () => {
    const { reg } = registry();
    const score = async (forced: MediaMatch) => (await matchFilename(reg, 'Alpha Show S01E01.mkv', 'auto', log, undefined, forced)).matches[0]?.score;
    expect(await score({ ...alpha, score: 0.7 } as MediaMatch)).toBe(0.7);
    expect(await score(alpha)).toBe(1);
  });
});

describe('LibraryIndex.folderMatch', () => {
  function setup() {
    const db = new DatabaseSync(':memory:');
    const index = new LibraryIndex(db);
    const add = (p: string, state: string, match: object | null) =>
      db.prepare("INSERT INTO files (path, size, mtime, state, match_json, fmt_hash) VALUES (?, 1, 1, ?, ?, 'f')").run(p, state, match && JSON.stringify(match));
    return { index, add };
  }
  const m = (id: string, score: number, type = 'series') => ({ provider: 'tmdb', id, title: id, type, score });

  it('retient la série majoritaire ; à égalité, la première par chemin', () => {
    const t = setup();
    t.add('Series/Show/a.mkv', 'ok', m('x', 0.9));
    t.add('Series/Show/b.mkv', 'ok', m('y', 0.9));
    expect(t.index.folderMatch('Series/Show')?.id).toBe('x');
    t.add('Series/Show/c.mkv', 'to_rename', m('y', 0.8));
    expect(t.index.folderMatch('Series/Show')).toMatchObject({ id: 'y', type: 'series' });
  });

  it('ignore score sous le seuil, films, états non vérifiés, autre carte et bibliothèque', () => {
    const t = setup();
    t.add('Series/Show/a.mkv', 'ok', m('low', 0.59));
    t.add('Series/Show/b.mkv', 'ok', m('film', 0.9, 'movie'));
    t.add('Series/Show/c.mkv', 'no_match', m('nm', 0.9));
    t.add('Series/Show/d.mkv', 'ignored', m('ig', 0.9));
    t.add('Series/Show2/e.mkv', 'ok', m('other', 0.9));
    expect(t.index.folderMatch('Series/Show')).toBeUndefined();
    expect(t.index.folderMatch('Series')).toBeUndefined();
    expect(t.index.folderMatch('Series/Show2')?.id).toBe('other');
  });
});
