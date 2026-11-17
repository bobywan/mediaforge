import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaMatch, MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { Indexer } from '../src/server/indexer.js';
import { LibraryIndex } from '../src/server/libraryIndex.js';

/**
 * Pipeline complet sans réseau : vrai disque (dossier temporaire), vrai Indexer + LibraryIndex (SQLite fichier),
 * faux fournisseurs déterministes. Scan -> lots -> index -> doublons -> relances incrémentales.
 */
let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'mf-pipe-'));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

const FILES = [
  'Films/Heat (1995).mkv', // déjà bien nommé
  'vrac/Heat.1995.1080p.mkv', // même destination : doublon
  'vrac/Aladdin.1992.mkv',
  'vrac/Aladdin.1992.mp4', // extension différente : doublon des deux côtés
  'vrac/Alien.1979.mkv', // à renommer
  'Series/Show/Show - 1x01.mkv', // déjà bien nommé
  'vrac/Le.Grand.Bleu.1988.CD1.mkv',
  'vrac/Le.Grand.Bleu.1988.CD2.mkv', // CD1 / CD2 : jamais doublons
  'vrac/Zzz.Inconnu.2001.mkv', // le fournisseur ne connaît pas
  'vrac/notes.txt', // pas une vidéo
];

function setup() {
  const searched: string[] = [];
  const make = (id: ProviderId): MetadataProvider => ({
    id,
    label: id,
    isConfigured: () => id === 'tmdb' || id === 'tvmaze',
    supports: () => true,
    search: async (q) => {
      searched.push(q.title);
      if (q.title.startsWith('Zzz')) return [];
      const hit: MediaMatch = {
        provider: id,
        id: 'x',
        title: q.title,
        type: q.kind === 'episode' || q.kind === 'anime' ? 'series' : 'movie',
        ...(q.year ? { year: q.year } : {}),
      };
      return [hit];
    },
  });
  const registry = new ProviderRegistry((['tmdb', 'tvmaze', 'anidb', 'omdb'] as const).map(make));
  return { searched, registry };
}

describe('pipeline : scan -> vérification par lots -> index -> doublons -> relance incrémentale', () => {
  it('états attendus à chaque étape', async () => {
    const root = path.join(tmp, 'media');
    for (const f of FILES) {
      await mkdir(path.dirname(path.join(root, f)), { recursive: true });
      await writeFile(path.join(root, f), 'x');
    }
    const db = new DatabaseSync(path.join(tmp, 'index.db'));
    const index = new LibraryIndex(db);
    const { searched, registry } = setup();
    const config = loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0', SCAN_BATCH: '3' });
    const indexer = new Indexer(index, registry, config, { warn: () => {}, error: () => {} });
    const run = async () => {
      searched.length = 0;
      expect(indexer.start()).toBe(true);
      await indexer.idle();
      expect(indexer.lastError).toBeNull();
    };
    const states = () => Object.fromEntries(Object.entries(index.counts()).filter(([, n]) => n > 0));

    // 1. premier run : 9 vidéos en 3 lots de 3
    await run();
    expect(states()).toEqual({ ok: 2, to_rename: 3, no_match: 1, duplicate: 3 });
    expect(indexer.progress).toMatchObject({ phase: null, found: 9, toVerify: 9, done: 9 });
    expect(index.list('duplicate', undefined, 10).items.map((i) => i.source)).toEqual([
      'vrac/Aladdin.1992.mkv',
      'vrac/Aladdin.1992.mp4',
      'vrac/Heat.1995.1080p.mkv',
    ]);
    expect(index.list('to_rename', undefined, 10).items.map((i) => i.destination)).toEqual([
      'Films/Alien (1979).mkv',
      'Films/Le Grand Bleu (1988) - cd1.mkv',
      'Films/Le Grand Bleu (1988) - cd2.mkv',
    ]);

    // 2. relance sans changement : rien n'est revérifié
    await run();
    expect(searched).toEqual([]);
    expect(states()).toEqual({ ok: 2, to_rename: 3, no_match: 1, duplicate: 3 });

    // 3. fichier ajouté, fichier bien nommé supprimé, fichier déplacé vers sa bonne destination, un doublon supprimé
    await writeFile(path.join(root, 'vrac/Brazil.1985.mkv'), 'x');
    await rm(path.join(root, 'Films/Heat (1995).mkv'));
    await rename(path.join(root, 'vrac/Alien.1979.mkv'), path.join(root, 'Films/Alien (1979).mkv'));
    await rm(path.join(root, 'vrac/Aladdin.1992.mp4'));
    await run();
    expect(states()).toEqual({ ok: 2, to_rename: 5, no_match: 1 });
    expect(new Set(searched)).toEqual(new Set(['Brazil', 'Alien', 'Heat', 'Aladdin'])); // nouveaux + doublons libérés, rien d'autre
    expect(index.list('to_rename', undefined, 10).items.map((i) => i.source)).toEqual([
      'vrac/Aladdin.1992.mkv',
      'vrac/Brazil.1985.mkv',
      'vrac/Heat.1995.1080p.mkv',
      'vrac/Le.Grand.Bleu.1988.CD1.mkv',
      'vrac/Le.Grand.Bleu.1988.CD2.mkv',
    ]);

    // 4. le fichier renommé a été purgé puis revu : plus aucune ligne pour l'ancien chemin
    expect(db.prepare("SELECT COUNT(*) AS n FROM files WHERE path = 'vrac/Alien.1979.mkv'").get()).toEqual({ n: 0 });
    await indexer.stop();
    db.close();
  });
});
