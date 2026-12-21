import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ApiCache } from '../src/api/cache.js';
import type { MediaMatch, MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig, type Config } from '../src/config/env.js';
import { Indexer } from '../src/server/indexer.js';
import { LibraryIndex } from '../src/server/libraryIndex.js';
import { buildApp } from '../src/server/app.js';

let tmp: string;
let n = 0;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'mf-idx-'));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

interface Probe {
  calls: number;
  fail: boolean;
  /** Remplace le titre renvoyé par le fournisseur (par défaut : celui de la requête). */
  title?: string;
}

function fakeRegistry(probe: Probe): ProviderRegistry {
  const make = (id: ProviderId): MetadataProvider => ({
    id,
    label: id,
    isConfigured: () => id === 'tmdb' || id === 'tvmaze',
    supports: () => true,
    search: async (q) => {
      probe.calls++;
      if (probe.fail) throw new Error('boom');
      const hit: MediaMatch = {
        provider: id,
        id: 'x1',
        title: probe.title ?? q.title,
        type: q.kind === 'episode' || q.kind === 'anime' ? 'series' : 'movie',
        ...(q.year ? { year: q.year } : {}),
      };
      return [hit];
    },
  });
  return new ProviderRegistry((['tmdb', 'tvmaze'] as const).map(make));
}

async function tree(files: string[]): Promise<string> {
  const root = path.join(tmp, `t${n++}`);
  await mkdir(root, { recursive: true });
  for (const f of files) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), 'x');
  }
  return root;
}

const log = { warn: () => {}, error: () => {} };

async function setup(files: string[], env: Record<string, string> = {}) {
  const root = await tree(files);
  const probe: Probe = { calls: 0, fail: false };
  const db = new DatabaseSync(':memory:');
  const index = new LibraryIndex(db);
  const registry = fakeRegistry(probe);
  const config = (extra: Record<string, string> = {}): Config =>
    loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0', ...env, ...extra });
  const indexer = new Indexer(index, registry, config(), log);
  const run = async (i: Indexer = indexer) => {
    expect(i.start()).toBe(true);
    await i.idle();
  };
  const row = (p: string) =>
    db.prepare('SELECT state, destination, size, mtime FROM files WHERE path = ?').get(p) as
      | { state: string; destination: string | null; size: number; mtime: number }
      | undefined;
  const states = () =>
    Object.fromEntries(
      (db.prepare('SELECT path, state FROM files ORDER BY path').all() as { path: string; state: string }[]).map((r) => [
        r.path,
        r.state,
      ]),
    );
  return { root, probe, db, index, registry, config, indexer, run, row, states };
}

describe('Indexer', () => {
  it('fichier bien nommé : ok, puis le 2e run ne rappelle plus le fournisseur', async () => {
    const t = await setup(['Films/Heat (1995).mkv']);
    await t.run();
    expect(t.row('Films/Heat (1995).mkv')?.state).toBe('ok');
    const calls = t.probe.calls;
    expect(calls).toBeGreaterThan(0);
    await t.run();
    expect(t.probe.calls).toBe(calls);
    expect(t.indexer.lastError).toBeNull();
    expect(t.indexer.lastRunAt).toBeTypeOf('number');
  });

  it('fichier mal nommé : to_rename avec destination, jamais renommé', async () => {
    const t = await setup(['vrac/Heat.1995.1080p.mkv']);
    await t.run();
    expect(t.row('vrac/Heat.1995.1080p.mkv')).toMatchObject({ state: 'to_rename', destination: 'vrac/Heat (1995).mkv' });
    expect((await stat(path.join(t.root, 'vrac/Heat.1995.1080p.mkv'))).isFile()).toBe(true);
  });

  it('destination déjà occupée par un fichier bien nommé : duplicate (l’autre reste ok)', async () => {
    const t = await setup(['vrac/Heat (1995).mkv', 'vrac/Heat.1995.1080p.mkv']);
    await t.run();
    expect(t.states()).toEqual({ 'vrac/Heat (1995).mkv': 'ok', 'vrac/Heat.1995.1080p.mkv': 'duplicate' });
    expect(t.index.list('duplicate', undefined, 10).items).toEqual([
      expect.objectContaining({
        source: 'vrac/Heat.1995.1080p.mkv',
        status: 'duplicate',
        destination: 'vrac/Heat (1995).mkv',
        message: 'Même destination que vrac/Heat (1995).mkv',
        duplicateOf: ['vrac/Heat (1995).mkv'],
      }),
    ]);
  });

  it('doublon entre lots et run différents : deux à renommer vers la même destination deviennent tous deux duplicate', async () => {
    const t = await setup(['v/Heat.1995.mkv', 'v/Heat.1995.720p.mkv'], { SCAN_BATCH: '1', SCAN_DRAIN: 'false' });
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.720p.mkv': 'to_rename', 'v/Heat.1995.mkv': 'pending' });
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.720p.mkv': 'duplicate', 'v/Heat.1995.mkv': 'duplicate' });
    const items = t.index.list('duplicate', undefined, 10).items;
    expect(items.map((i) => [i.source, i.duplicateOf])).toEqual([
      ['v/Heat.1995.720p.mkv', ['v/Heat.1995.mkv']],
      ['v/Heat.1995.mkv', ['v/Heat.1995.720p.mkv']],
    ]);
  });

  it('extension différente (.mkv / .mp4) : même film, donc duplicate', async () => {
    const t = await setup(['vrac/Aladdin (1992).mkv', 'vrac/Aladdin.1992.mp4']);
    await t.run();
    expect(t.states()).toEqual({ 'vrac/Aladdin (1992).mkv': 'ok', 'vrac/Aladdin.1992.mp4': 'duplicate' });
  });

  it('CD1 / CD2 : destinations distinctes (- cd1 / - cd2), jamais duplicate', async () => {
    const t = await setup(['Films/X (2026).CD1.mkv', 'Films/X (2026).CD2.mkv']);
    await t.run();
    expect(t.row('Films/X (2026).CD1.mkv')).toMatchObject({ state: 'to_rename', destination: 'Films/X (2026) - cd1.mkv' });
    expect(t.row('Films/X (2026).CD2.mkv')).toMatchObject({ state: 'to_rename', destination: 'Films/X (2026) - cd2.mkv' });
  });

  it('ignorer un doublon dissout le groupe : l’autre est re-vérifié et redevient to_rename', async () => {
    const t = await setup(['v/Heat.1995.mkv', 'v/Heat.1995.720p.mkv']);
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.mkv': 'duplicate', 'v/Heat.1995.720p.mkv': 'duplicate' });
    expect(t.index.setIgnored(['v/Heat.1995.720p.mkv'], true)).toBe(1);
    expect(t.states()).toEqual({ 'v/Heat.1995.mkv': 'pending', 'v/Heat.1995.720p.mkv': 'ignored' });
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.mkv': 'to_rename', 'v/Heat.1995.720p.mkv': 'ignored' });
    // dé-ignorer : le groupe se reforme au run suivant
    t.index.setIgnored(['v/Heat.1995.720p.mkv'], false);
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.mkv': 'duplicate', 'v/Heat.1995.720p.mkv': 'duplicate' });
  });

  it('fichier supprimé du disque : son doublon est libéré au run suivant', async () => {
    const t = await setup(['vrac/Heat (1995).mkv', 'vrac/Heat.1995.mkv']);
    await t.run();
    await rm(path.join(t.root, 'vrac/Heat (1995).mkv'));
    await t.run(); // purge puis re-vérification dans le même run
    expect(t.states()).toEqual({ 'vrac/Heat.1995.mkv': 'to_rename' });
  });

  it('score < 0.6 : jamais ok', async () => {
    const t = await setup(['Films/Heat.mkv']);
    t.probe.title = 'Hea<t'; // destination identique à la source, mais similarité 0.57
    await t.run();
    expect(t.row('Films/Heat.mkv')?.state).toBe('no_match');
  });

  it('changement de taille ou de date : re-vérifié', async () => {
    const t = await setup(['Films/Heat (1995).mkv', 'Films/Alien (1979).mkv']);
    await t.run();
    const before = t.probe.calls;
    await writeFile(path.join(t.root, 'Films/Heat (1995).mkv'), 'plus long');
    await utimes(path.join(t.root, 'Films/Alien (1979).mkv'), new Date(), new Date(Date.now() + 60_000));
    await t.run();
    expect(t.probe.calls).toBe(before + 2);
    expect(t.states()).toEqual({ 'Films/Alien (1979).mkv': 'ok', 'Films/Heat (1995).mkv': 'ok' });
  });

  it('changement de format : re-vérifié', async () => {
    const t = await setup(['Films/Heat (1995).mkv']);
    await t.run();
    const before = t.probe.calls;
    const other = new Indexer(t.index, t.registry, t.config({ MOVIE_FORMAT: 'Cinema/{title}' }), log);
    await t.run(other);
    expect(t.probe.calls).toBe(before + 1);
    expect(t.row('Films/Heat (1995).mkv')).toMatchObject({ state: 'to_rename', destination: 'Films/Heat.mkv' });
  });

  it('ignoré : tient (même après changement de format) jusqu’à modification du fichier', async () => {
    const t = await setup(['vrac/Heat.1995.mkv']);
    await t.run();
    expect(t.index.setIgnored(['vrac/Heat.1995.mkv', 'absent.mkv'], true)).toBe(1);
    const calls = t.probe.calls;
    await t.run();
    await t.run(new Indexer(t.index, t.registry, t.config({ MOVIE_FORMAT: 'X/{title}' }), log));
    expect(t.row('vrac/Heat.1995.mkv')?.state).toBe('ignored');
    expect(t.probe.calls).toBe(calls);

    await writeFile(path.join(t.root, 'vrac/Heat.1995.mkv'), 'modifié');
    await t.run();
    expect(t.row('vrac/Heat.1995.mkv')?.state).toBe('to_rename');
  });

  it('unignore : repasse pending puis est re-vérifié', async () => {
    const t = await setup(['vrac/Heat.1995.mkv']);
    await t.run();
    t.index.setIgnored(['vrac/Heat.1995.mkv'], true);
    expect(t.index.setIgnored(['vrac/Heat.1995.mkv'], false)).toBe(1);
    expect(t.row('vrac/Heat.1995.mkv')?.state).toBe('pending');
    await t.run();
    expect(t.row('vrac/Heat.1995.mkv')?.state).toBe('to_rename');
  });

  it('erreur fournisseur : reste pending, pas no_match, run arrêté ; reprend ensuite', async () => {
    const t = await setup(['vrac/Heat.1995.mkv', 'vrac/Alien.1979.mkv']);
    t.probe.fail = true;
    await t.run();
    expect(t.states()).toEqual({ 'vrac/Alien.1979.mkv': 'pending', 'vrac/Heat.1995.mkv': 'pending' });
    expect(t.indexer.lastError).toMatch(/fournisseur/i);
    t.probe.fail = false;
    await t.run();
    expect(t.states()).toEqual({ 'vrac/Alien.1979.mkv': 'to_rename', 'vrac/Heat.1995.mkv': 'to_rename' });
    expect(t.indexer.lastError).toBeNull();
  });

  it('SCAN_DRAIN=false : un lot par run, le reste attend le run suivant', async () => {
    const t = await setup(['a/A.1991.mkv', 'a/B.1992.mkv', 'a/C.1993.mkv', 'a/D.1994.mkv', 'a/E.1995.mkv'], { SCAN_BATCH: '2', SCAN_DRAIN: 'false' });
    const pending = () => Object.values(t.states()).filter((s) => s === 'pending').length;
    await t.run();
    expect(pending()).toBe(3);
    await t.run();
    expect(pending()).toBe(1);
    await t.run();
    expect(pending()).toBe(0);
  });

  describe('SCAN_MIN_AGE_MINUTES', () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const age = (root: string, file: string, minutes: number) => utimes(path.join(root, file), ago(minutes), ago(minutes));

    it('fichier trop récent : reste pending, aucun appel fournisseur, compté dans tooRecent ; vérifié une fois assez vieux', async () => {
      const t = await setup(['vrac/Alien.1979.mkv', 'vrac/Heat.1995.mkv'], { SCAN_MIN_AGE_MINUTES: '10' });
      await age(t.root, 'vrac/Alien.1979.mkv', 60); // Heat.1995.mkv vient d'être écrit
      await t.run();
      expect(t.states()).toEqual({ 'vrac/Alien.1979.mkv': 'to_rename', 'vrac/Heat.1995.mkv': 'pending' });
      expect(t.index.counts()).toMatchObject({ pending: 1, to_rename: 1, no_match: 0 });
      expect(t.indexer.tooRecent).toBe(1);
      expect(t.indexer.progress).toMatchObject({ found: 2, toVerify: 1, done: 1 });
      expect(t.indexer.lastError).toBeNull();
      const calls = t.probe.calls;
      await age(t.root, 'vrac/Heat.1995.mkv', 11);
      await t.run();
      expect(t.states()).toEqual({ 'vrac/Alien.1979.mkv': 'to_rename', 'vrac/Heat.1995.mkv': 'to_rename' });
      expect(t.indexer.tooRecent).toBe(0);
      expect(t.probe.calls).toBeGreaterThan(calls);
    });

    it('lot composé uniquement de fichiers trop récents : le run s’arrête proprement, sans boucle ni erreur', async () => {
      const t = await setup(['a/A.1991.mkv', 'a/B.1992.mkv', 'a/C.1993.mkv'], { SCAN_MIN_AGE_MINUTES: '10', SCAN_BATCH: '1' });
      await t.run();
      expect(Object.values(t.states())).toEqual(['pending', 'pending', 'pending']);
      expect(t.probe.calls).toBe(0);
      expect(t.indexer.tooRecent).toBe(3);
      expect(t.indexer.lastError).toBeNull();
      expect(t.indexer.progress).toMatchObject({ phase: null, toVerify: 0, done: 0 });
    });

    it('les fichiers trop récents ne prennent pas la place du lot : un fichier mûr qui les suit est vérifié', async () => {
      const t = await setup(['a/A.1991.mkv', 'b/B.1992.mkv'], { SCAN_MIN_AGE_MINUTES: '10', SCAN_BATCH: '1' });
      await age(t.root, 'b/B.1992.mkv', 60);
      await t.run();
      expect(t.states()).toEqual({ 'a/A.1991.mkv': 'pending', 'b/B.1992.mkv': 'to_rename' });
    });

    it('un fichier déjà vérifié puis modifié repasse pending tant qu’il est trop récent', async () => {
      const t = await setup(['vrac/Heat.1995.mkv'], { SCAN_MIN_AGE_MINUTES: '10' });
      await age(t.root, 'vrac/Heat.1995.mkv', 60);
      await t.run();
      expect(t.row('vrac/Heat.1995.mkv')?.state).toBe('to_rename');
      await writeFile(path.join(t.root, 'vrac/Heat.1995.mkv'), 'plus gros'); // le téléchargement continue : mtime et taille changent
      await t.run();
      expect(t.row('vrac/Heat.1995.mkv')?.state).toBe('pending');
      expect(t.indexer.tooRecent).toBe(1);
    });

    it('0 = désactivé : un fichier tout juste écrit est vérifié', async () => {
      const t = await setup(['vrac/Heat.1995.mkv'], { SCAN_MIN_AGE_MINUTES: '0' });
      await t.run();
      expect(t.row('vrac/Heat.1995.mkv')?.state).toBe('to_rename');
      expect(t.indexer.tooRecent).toBe(0);
    });
  });

  it('drain (défaut) : un run enchaîne les lots de SCAN_BATCH jusqu’à épuisement, un commit par lot', async () => {
    const t = await setup(['a/A.1991.mkv', 'a/B.1992.mkv', 'a/C.1993.mkv', 'a/D.1994.mkv', 'a/E.1995.mkv'], { SCAN_BATCH: '2' });
    const seen: number[] = [];
    const resolve = t.index.resolve.bind(t.index);
    t.index.resolve = (results, fmt) => {
      resolve(results, fmt);
      seen.push(t.indexer.progress.done);
    };
    await t.run();
    expect(Object.values(t.states())).toEqual(Array(5).fill('to_rename'));
    expect(seen).toEqual([0, 2, 4]); // done est incrémenté après chaque commit : visible entre deux lots
    expect(t.indexer.progress).toMatchObject({ phase: null, found: 5, toVerify: 5, done: 5 });
  });

  it('drain : une erreur fournisseur arrête le run, les fichiers restent pending (jamais no_match)', async () => {
    const t = await setup(['a/A.1991.mkv', 'a/B.1992.mkv', 'a/C.1993.mkv', 'a/D.1994.mkv'], { SCAN_BATCH: '2' });
    const search = t.registry.get('tmdb')!.search;
    let calls = 0;
    for (const id of ['tmdb', 'tvmaze'] as const) {
      const p = t.registry.get(id)!;
      p.search = async (q) => {
        if (++calls > 2) throw new Error('boom'); // 2e lot : fournisseurs en panne
        return search(q);
      };
    }
    await t.run();
    expect(Object.values(t.states()).sort()).toEqual(['pending', 'pending', 'to_rename', 'to_rename']);
    expect(t.indexer.lastError).toMatch(/fournisseur/i);
    expect(t.indexer.progress).toMatchObject({ toVerify: 4, done: 2 });
  });

  it('drain : stop() entre deux lots arrête le run proprement', async () => {
    const t = await setup(['a/A.1991.mkv', 'a/B.1992.mkv', 'a/C.1993.mkv'], { SCAN_BATCH: '1' });
    const resolve = t.index.resolve.bind(t.index);
    t.index.resolve = (results, fmt) => {
      resolve(results, fmt);
      void t.indexer.stop();
    };
    expect(t.indexer.start()).toBe(true);
    await t.indexer.idle();
    expect(Object.values(t.states()).filter((s) => s === 'pending')).toHaveLength(2);
  });

  it('drain : un lot qui ne réduit pas pending arrête le run au lieu de boucler', async () => {
    const t = await setup(['a/A.1991.mkv', 'a/B.1992.mkv'], { SCAN_BATCH: '1' });
    let batches = 0;
    t.index.resolve = () => void batches++; // verdict jamais enregistré : les lignes restent pending
    await t.run();
    expect(batches).toBe(1);
  });

  it('chemins disparus nettoyés après un parcours complet', async () => {
    const t = await setup(['a/Heat.1995.mkv', 'a/Alien.1979.mkv']);
    await t.run();
    await rm(path.join(t.root, 'a/Heat.1995.mkv'));
    await t.run();
    expect(Object.keys(t.states())).toEqual(['a/Alien.1979.mkv']);
  });

  it('bibliothèque soudain vide (volume démonté ?) : l’index n’est pas vidé', async () => {
    const t = await setup(['a/Heat.1995.mkv']);
    await t.run();
    await rm(path.join(t.root, 'a'), { recursive: true });
    await t.run();
    expect(Object.keys(t.states())).toEqual(['a/Heat.1995.mkv']);
  });

  it('dossiers choisis : seuls ceux-là sont scannés (le choix de l’interface l’emporte sur SCAN_FOLDERS) ; dossier absent : loggé, les autres passent', async () => {
    const t = await setup(['a/Heat.1995.mkv', 'b/Alien.1979.mkv', 'c/Ronin.1998.mkv'], { SCAN_FOLDERS: 'a' });
    await t.run();
    expect(Object.keys(t.states())).toEqual(['a/Heat.1995.mkv']);
    expect(await t.indexer.availableFolders()).toEqual(['a', 'b', 'c']);
    t.index.setScanFolders(['b', 'ghost', 'c']);
    await t.run();
    expect(Object.keys(t.states()).sort()).toEqual(['a/Heat.1995.mkv', 'b/Alien.1979.mkv', 'c/Ronin.1998.mkv']); // ghost ignoré : pas de purge
    expect(t.indexer.lastError).toMatch(/1 dossier/);
  });

  it('scan ciblé : seuls les chemins donnés sont vus ; les fichiers hors périmètre ne sont jamais purgés, ceux disparus du périmètre le sont', async () => {
    const t = await setup(['a/Heat.1995.mkv', 'a/Alien.1979.mkv', 'b/Ronin.1998.mkv']);
    await t.run();
    await rm(path.join(t.root, 'a/Heat.1995.mkv'));
    await rm(path.join(t.root, 'b/Ronin.1998.mkv'));
    await writeFile(path.join(t.root, 'a/Brazil.1985.mkv'), 'x');
    await writeFile(path.join(t.root, 'b/Seven.1995.mkv'), 'x');
    expect(t.indexer.start(['a'])).toBe(true);
    await t.indexer.idle();
    expect(Object.keys(t.states())).toEqual(['a/Alien.1979.mkv', 'a/Brazil.1985.mkv', 'b/Ronin.1998.mkv']); // Ronin disparu mais hors périmètre
    expect(t.states()['a/Brazil.1985.mkv']).toBe('to_rename'); // nouveau fichier du périmètre : vérifié
    expect(t.index.getScanFolders()).toBeNull(); // le choix de dossiers enregistré n'est pas touché
  });

  it('scan ciblé sur un fichier : lui seul est indexé', async () => {
    const t = await setup(['a/Heat.1995.mkv', 'a/Alien.1979.mkv']);
    expect(t.indexer.start(['a/Heat.1995.mkv'])).toBe(true);
    await t.indexer.idle();
    expect(t.states()).toEqual({ 'a/Heat.1995.mkv': 'to_rename' });
    expect(t.indexer.lastError).toBeNull();
  });

  it('scan ciblé : seuls les fichiers en attente du périmètre sont vérifiés', async () => {
    const t = await setup(['a/A.1991.mkv', 'a/B.1992.mkv', 'b/C.1993.mkv'], { SCAN_BATCH: '1', SCAN_DRAIN: 'false' });
    await t.run(); // un seul lot : A vérifié, B et C en attente
    expect(t.indexer.start(['b'])).toBe(true);
    await t.indexer.idle();
    expect(t.states()).toEqual({ 'a/A.1991.mkv': 'to_rename', 'a/B.1992.mkv': 'pending', 'b/C.1993.mkv': 'to_rename' });
  });

  it('scan ciblé : un fichier du périmètre disparu en cours de route ne vide rien (lastError, pas de purge)', async () => {
    const t = await setup(['a/Heat.1995.mkv', 'a/Alien.1979.mkv']);
    await t.run();
    await rm(path.join(t.root, 'a/Alien.1979.mkv'));
    expect(t.indexer.start(['a/Alien.1979.mkv'])).toBe(true);
    await t.indexer.idle();
    expect(t.indexer.lastError).toMatch(/1 dossier/);
    expect(Object.keys(t.states()).sort()).toEqual(['a/Alien.1979.mkv', 'a/Heat.1995.mkv']);
  });

  it('expose la phase et les compteurs de progression', async () => {
    const t = await setup(['a/Heat.1995.mkv', 'a/Alien.1979.mkv']);
    expect(t.indexer.progress).toMatchObject({ phase: null, found: 0, toVerify: 0, startedAt: null });
    await t.run();
    expect(t.indexer.progress).toMatchObject({ phase: null, found: 2, toVerify: 2 });
    expect(t.indexer.progress.startedAt).toBeTypeOf('number');
  });

  it('phases observables pendant le run : scanning puis verifying, null à la fin', async () => {
    const t = await setup(['a/Heat.1995.mkv', 'a/Alien.1979.mkv']);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const slow: MetadataProvider = {
      id: 'tmdb',
      label: 'tmdb',
      isConfigured: () => true,
      supports: () => true,
      search: async (q) => {
        await gate;
        return [{ provider: 'tmdb', id: 'x1', title: q.title, type: 'movie' }];
      },
    };
    const indexer = new Indexer(t.index, new ProviderRegistry([slow]), t.config(), log);
    expect(indexer.start()).toBe(true);
    expect(indexer.progress.phase).toBe('scanning');
    for (let i = 0; i < 100 && indexer.progress.phase !== 'verifying'; i++) await new Promise((r) => setTimeout(r, 5));
    expect(indexer.progress).toMatchObject({ phase: 'verifying', found: 2, toVerify: 2 });
    const stuck = indexer.progress.updatedAt;
    await new Promise((r) => setTimeout(r, 30));
    expect(indexer.progress.updatedAt).toBe(stuck); // bloqué chez le fournisseur : pas de fausse activité
    open();
    await indexer.idle();
    expect(indexer.progress.phase).toBeNull();
    expect(indexer.progress.updatedAt).toBe(indexer.lastRunAt);
  });

  it('run en erreur : phase remise à null, compteurs conservés', async () => {
    const t = await setup(['vrac/Heat.1995.mkv']);
    t.probe.fail = true;
    await t.run();
    expect(t.indexer.lastError).toBeTypeOf('string');
    expect(t.indexer.progress).toMatchObject({ phase: null, found: 1, toVerify: 1 });
  });

  it('un nouveau run remet les compteurs à zéro', async () => {
    const t = await setup(['a/Heat.1995.mkv']);
    await t.run();
    const first = t.indexer.progress.startedAt!;
    await new Promise((r) => setTimeout(r, 5));
    await t.run(); // rien de nouveau à vérifier
    expect(t.indexer.progress).toMatchObject({ phase: null, found: 1, toVerify: 0 });
    expect(t.indexer.progress.startedAt!).toBeGreaterThan(first);
  });

  it('single-flight : un seul run à la fois', async () => {
    const t = await setup(['a/Heat.1995.mkv']);
    expect(t.indexer.start()).toBe(true);
    expect(t.indexer.running).toBe(true);
    expect(t.indexer.start()).toBe(false);
    await t.indexer.idle();
    expect(t.indexer.running).toBe(false);
    expect(t.indexer.start()).toBe(true);
    await t.indexer.idle();
  });

  it('dossier racine introuvable : lastError, rien ne plante', async () => {
    const t = await setup([]);
    await rm(t.root, { recursive: true });
    await t.run();
    expect(t.indexer.lastError).toBeTypeOf('string');
  });
});

describe('Indexer.schedule', () => {
  afterEach(() => vi.useRealTimers());

  it('premier run après ~10 s puis périodique ; stop() arrête le timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    const t = await setup(['a/Heat.1995.mkv']);
    const start = vi.spyOn(t.indexer, 'start');
    t.indexer.schedule(1);
    vi.advanceTimersByTime(9_000);
    expect(start).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(start).toHaveBeenCalledTimes(1);
    await t.indexer.idle();
    vi.advanceTimersByTime(60_000);
    expect(start).toHaveBeenCalledTimes(2);
    await t.indexer.idle();
    await t.indexer.stop();
    vi.advanceTimersByTime(10 * 60_000);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('0 minute : désactivé', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
    const t = await setup([]);
    const start = vi.spyOn(t.indexer, 'start');
    t.indexer.schedule(0);
    vi.advanceTimersByTime(3_600_000);
    expect(start).not.toHaveBeenCalled();
  });
});

describe('API /api/index', () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  async function appWith(files: string[], probe: Probe = { calls: 0, fail: false }) {
    const root = await tree(files);
    const cache = new ApiCache(':memory:');
    app = await buildApp({
      config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0' }),
      registry: fakeRegistry(probe),
      cache,
    });
    const scan = async () => {
      const res = await app.inject({ method: 'POST', url: '/api/index/scan' });
      // Attend la fin du run via le statut.
      for (let i = 0; i < 200 && (await app.inject({ url: '/api/index/status' })).json().running; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      return res;
    };
    const status = async () => (await app.inject({ url: '/api/index/status' })).json();
    return { root, scan, status, probe };
  }

  it('scan 202 { started }, status, items', async () => {
    const t = await appWith(['vrac/Heat (1995).mkv', 'vrac/Alien.1979.mkv', 'vrac/Heat.1995.mkv']);
    expect((await t.status()).counts).toEqual({ pending: 0, ok: 0, to_rename: 0, no_match: 0, conflict: 0, duplicate: 0, ignored: 0 });
    expect(await t.status()).toMatchObject({ phase: null, found: 0, toVerify: 0, startedAt: null, updatedAt: null });
    const res = await t.scan();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ started: true });
    const st = await t.status();
    expect(st).toMatchObject({ running: false, counts: { ok: 1, to_rename: 1, duplicate: 1 }, lastError: null, done: 3 });
    expect(st.lastRunAt).toBeTypeOf('number');
    expect(st.tooRecent).toBe(0);
    expect(st).toMatchObject({ phase: null, found: 3, toVerify: 3, startedAt: expect.any(Number), updatedAt: expect.any(Number) });

    const list = (await app.inject({ url: '/api/index/items?state=to_rename' })).json();
    expect(list).toEqual({
      items: [
        {
          source: 'vrac/Alien.1979.mkv',
          status: 'ready',
          destination: 'vrac/Alien (1979).mkv',
          match: expect.objectContaining({ provider: 'tmdb', title: 'Alien', score: 1 }),
        },
      ],
      next: null,
    });
    const dup = (await app.inject({ url: '/api/index/items?state=duplicate' })).json();
    expect(dup.items).toEqual([
      expect.objectContaining({
        source: 'vrac/Heat.1995.mkv',
        status: 'duplicate',
        destination: 'vrac/Heat (1995).mkv',
        message: 'Même destination que vrac/Heat (1995).mkv',
        duplicateOf: ['vrac/Heat (1995).mkv'],
      }),
    ]);
    // un doublon ignoré sort du groupe
    await app.inject({ method: 'POST', url: '/api/index/ignore', payload: { paths: ['vrac/Heat.1995.mkv'] } });
    expect((await t.status()).counts).toMatchObject({ duplicate: 0, ignored: 1, ok: 1 });
  });

  it('un 2e POST pendant un run renvoie started:false', async () => {
    const t = await appWith(['a/Heat.1995.mkv']);
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/index/scan' }),
      app.inject({ method: 'POST', url: '/api/index/scan' }),
    ]);
    expect([a.json().started, b.json().started].sort()).toEqual([false, true]);
    await t.scan();
  });

  it('items : pagination par curseur, tri par chemin, validation', async () => {
    const t = await appWith(['v/A.1991.mkv', 'v/B.1992.mkv', 'v/C.1993.mkv']);
    await t.scan();
    const p1 = (await app.inject({ url: '/api/index/items?state=to_rename&limit=2' })).json();
    expect(p1.items.map((i: { source: string }) => i.source)).toEqual(['v/A.1991.mkv', 'v/B.1992.mkv']);
    expect(p1.next).toBe('v/B.1992.mkv');
    const p2 = (await app.inject({ url: `/api/index/items?state=to_rename&limit=2&cursor=${encodeURIComponent(p1.next)}` })).json();
    expect(p2.items.map((i: { source: string }) => i.source)).toEqual(['v/C.1993.mkv']);
    expect(p2.next).toBeNull();
    for (const q of ['', 'state=ok', 'state=pending', 'state=to_rename&limit=0', 'state=to_rename&limit=1001']) {
      expect((await app.inject({ url: `/api/index/items?${q}` })).statusCode, q).toBe(400);
    }
  });

  it('ignore / unignore', async () => {
    const t = await appWith(['v/A.1991.mkv', 'v/B.1992.mkv']);
    await t.scan();
    const ign = await app.inject({ method: 'POST', url: '/api/index/ignore', payload: { paths: ['v/A.1991.mkv', 'nope.mkv'] } });
    expect(ign.json()).toEqual({ updated: 1 });
    expect((await t.status()).counts).toMatchObject({ ignored: 1, to_rename: 1 });
    const list = (await app.inject({ url: '/api/index/items?state=ignored' })).json();
    expect(list.items).toEqual([{ source: 'v/A.1991.mkv', status: 'ignored' }]);
    const un = await app.inject({ method: 'POST', url: '/api/index/unignore', payload: { paths: ['v/A.1991.mkv'] } });
    expect(un.json()).toEqual({ updated: 1 });
    expect((await t.status()).counts).toMatchObject({ pending: 1, ignored: 0 });
  });

  it('chemins invalides et corps invalide : 400', async () => {
    await appWith([]);
    for (const url of ['/api/index/ignore', '/api/index/unignore']) {
      for (const paths of [['../x.mkv'], ['/abs.mkv'], ['a/../b.mkv'], ['a//b.mkv'], ['C:\\x.mkv'], ['a\0b.mkv'], [], [''], [{}]]) {
        const res = await app.inject({ method: 'POST', url, payload: { paths } });
        expect(res.statusCode, `${url} ${JSON.stringify(paths)}`).toBe(400);
      }
      expect((await app.inject({ method: 'POST', url, payload: { paths: Array(1001).fill('a.mkv') } })).statusCode).toBe(400);
    }
  });

  it('apply : la ligne de from suit le fichier ; hors destination prévue, elle est re-vérifiée au scan', async () => {
    const t = await appWith(['vrac/Heat.1995.mkv', 'vrac/Alien.1979.mkv']);
    await t.scan();
    expect((await t.status()).counts).toMatchObject({ to_rename: 2 });
    const res = await app.inject({
      method: 'POST',
      url: '/api/rename/apply',
      payload: { operations: [{ from: 'vrac/Heat.1995.mkv', to: 'Films/Heat (1995).mkv' }] },
    });
    expect(res.json().results[0].status).toBe('renamed');
    expect((await t.status()).counts).toMatchObject({ pending: 1, to_rename: 1 }); // `Films/` n'est pas la destination prévue (`vrac/…`) : re-vérifié au scan
    await t.scan();
    expect((await t.status()).counts).toMatchObject({ ok: 1, to_rename: 1 });
    // opération en erreur : l'index n'est pas touché
    await app.inject({
      method: 'POST',
      url: '/api/rename/apply',
      payload: { operations: [{ from: 'vrac/Alien.1979.mkv', to: 'Films/Heat (1995).mkv' }] },
    });
    expect((await t.status()).counts).toMatchObject({ ok: 1, to_rename: 1 });
  });

  it('scan sans corps ou avec {} (comme le bouton de l’UI) : 202', async () => {
    await appWith(['a/Heat.1995.mkv']);
    const bare = await app.inject({ method: 'POST', url: '/api/index/scan' });
    expect(bare.statusCode).toBe(202);
    for (let i = 0; i < 200 && (await app.inject({ url: '/api/index/status' })).json().running; i++) await new Promise((r) => setTimeout(r, 5));
    const json = await app.inject({ method: 'POST', url: '/api/index/scan', headers: { 'content-type': 'application/json' }, payload: '{}' });
    expect(json.statusCode).toBe(202);
    for (let i = 0; i < 200 && (await app.inject({ url: '/api/index/status' })).json().running; i++) await new Promise((r) => setTimeout(r, 5));
    const empty = await app.inject({ method: 'POST', url: '/api/index/scan', headers: { 'content-type': 'application/json' }, payload: '' });
    expect(empty.statusCode).toBe(202);
    // Les autres routes restent strictes : corps JSON vide refusé.
    const strict = await app.inject({ method: 'POST', url: '/api/index/ignore', headers: { 'content-type': 'application/json' }, payload: '' });
    expect(strict.statusCode).toBe(400);
  });

  it('scan ciblé { paths } : dossier ou fichier, 202 { started }, choix de dossiers inchangé ; chemins hors racine, absents ou non vidéo : 400', async () => {
    const t = await appWith(['Series/A/Heat.1995.mkv', 'Series/B/Alien.1979.mkv', 'Series/B/notes.txt']);
    const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/index/scan', payload: payload as object });
    for (const paths of [[], ['../x'], ['/etc'], ['Series/absent'], ['Series/B/notes.txt'], ['Series/A', 'ghost'], [''], Array(101).fill('Series/A'), 'Series/A']) {
      const res = await post({ paths });
      expect(res.statusCode, JSON.stringify(paths)).toBe(400);
    }
    expect((await t.status()).running).toBe(false); // un chemin invalide refuse tout, rien ne démarre
    expect((await post({ paths: ['Series/A'] })).json()).toEqual({ started: true });
    expect((await post({ paths: ['Series/B/Alien.1979.mkv'] })).json()).toEqual({ started: false }); // déjà en cours
    for (let i = 0; i < 200 && (await t.status()).running; i++) await new Promise((r) => setTimeout(r, 5));
    expect((await t.status()).counts).toMatchObject({ to_rename: 1 });
    expect((await post({ paths: ['Series/B/Alien.1979.mkv'] })).json()).toEqual({ started: true });
    for (let i = 0; i < 200 && (await t.status()).running; i++) await new Promise((r) => setTimeout(r, 5));
    expect((await t.status()).counts).toMatchObject({ to_rename: 2 });
    expect((await app.inject({ url: '/api/index/folders' })).json().selected).toEqual([]);
  });

  it('GET/PUT /api/index/visible-libraries : bibliothèques de premier niveau, liste vide = tout, noms inconnus refusés', async () => {
    await appWith(['Films/a.1990.mkv', 'Series/b/c.mkv']);
    const get = async () => (await app.inject({ url: '/api/index/visible-libraries' })).json();
    expect(await get()).toEqual({ available: ['Films', 'Series'], selected: [] });
    const put = (libraries: unknown) => app.inject({ method: 'PUT', url: '/api/index/visible-libraries', payload: { libraries } as object });
    expect((await put(['Series'])).json()).toEqual({ selected: ['Series'] });
    expect(await get()).toEqual({ available: ['Films', 'Series'], selected: ['Series'] });
    expect((await app.inject({ url: '/api/index/folders' })).json().selected).toEqual([]); // indépendant du choix de scan
    for (const bad of [['Nope'], ['Series/b'], ['../x'], [''], Array(501).fill('Series')]) expect((await put(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    expect((await put([])).json()).toEqual({ selected: [] });
    expect((await get()).selected).toEqual([]);
  });

  it('items et clean : `prefix` limite à un dossier ou à un fichier, sans casser l’appel sans prefix', async () => {
    const t = await appWith(['Series/A/1.1991.mkv', 'Series/A 2/2.1992.mkv', 'Films/3.1993.mkv']);
    await t.scan();
    const items = async (q: string) => (await app.inject({ url: `/api/index/items?state=to_rename${q}` })).json().items.map((i: { source: string }) => i.source);
    expect(await items('')).toHaveLength(3);
    expect(await items('&prefix=Series')).toHaveLength(2);
    expect(await items('&prefix=Series%2FA')).toEqual(['Series/A/1.1991.mkv']);
    expect(await items('&prefix=Films%2F3.1993.mkv')).toEqual(['Films/3.1993.mkv']);
    for (const q of ['prefix=', 'prefix=..%2Fx', 'prefix=a%2F%2Fb', 'prefix=%2Fabs']) {
      expect((await app.inject({ url: `/api/index/items?state=to_rename&${q}` })).statusCode, q).toBe(400);
      expect((await app.inject({ url: `/api/index/clean?${q}` })).statusCode, q).toBe(400);
    }
    expect((await app.inject({ url: '/api/index/clean?prefix=Series%2FA' })).json().items).toEqual([]);
  });

  it('changer l’association d’un dossier ne touche pas les fichiers de l’autre dossier au même titre', async () => {
    const t = await appWith(['Series/T 1987/T.S01E01.mkv', 'Series/T 2003/T.S01E01.mkv']);
    await t.scan();
    const choice = { provider: 'tmdb', id: 'zz', title: 'T 2003', year: 2003, type: 'series' };
    const res = await app.inject({ method: 'POST', url: '/api/rename/plan', payload: { files: ['Series/T 2003/T.S01E01.mkv'], choice } });
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(1);
    const ids = Object.fromEntries(
      (await app.inject({ url: '/api/index/library' })).json().groups.map((g: { folder: string; id: string }) => [g.folder, g.id]),
    );
    expect(ids).toEqual({ 'Series/T 1987': 'x1', 'Series/T 2003': 'zz' });
  });

  it('fermeture du serveur en plein run : le run finit avant la fermeture de la base, sans erreur', async () => {
    const root = await tree(['a/Heat.1995.mkv']);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inSearch = new Promise<void>((r) => (entered = r));
    const slow = new ProviderRegistry(
      (['tmdb', 'tvmaze'] as const).map((id) => ({
        id,
        label: id,
        isConfigured: () => id === 'tmdb' || id === 'tvmaze',
        supports: () => true,
        search: async (q) => {
          entered();
          await gate;
          return [{ provider: id, id: '1', title: q.title, type: 'movie' as const, ...(q.year ? { year: q.year } : {}) }];
        },
      })),
    );
    const cache = new ApiCache(':memory:');
    const close = vi.spyOn(cache, 'close');
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0' }), registry: slow, cache });
    expect((await app.inject({ method: 'POST', url: '/api/index/scan' })).json()).toEqual({ started: true });
    await inSearch;
    let closed = false;
    const closing = app.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 30));
    expect(closed).toBe(false); // attend le run
    expect(close).not.toHaveBeenCalled();
    release();
    await expect(closing).resolves.toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }) }); // pour l'afterEach
  });

  it('base fichier déjà existante (sans table files) puis redémarrage : l’index persiste, aucun appel fournisseur au 2e démarrage', async () => {
    const root = await tree(['vrac/Heat.1995.mkv']);
    const file = path.join(tmp, `db${n++}`, 'mf.db');
    const legacy = new ApiCache(file); // base de la phase précédente : api_cache seulement
    legacy.close();
    const probe: Probe = { calls: 0, fail: false };
    const boot = async () => {
      const a = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0' }), registry: fakeRegistry(probe), cache: new ApiCache(file) });
      await a.inject({ method: 'POST', url: '/api/index/scan' });
      for (let i = 0; i < 200 && (await a.inject({ url: '/api/index/status' })).json().running; i++) await new Promise((r) => setTimeout(r, 5));
      const counts = (await a.inject({ url: '/api/index/status' })).json().counts;
      await a.close();
      return counts;
    };
    expect(await boot()).toMatchObject({ to_rename: 1 });
    const calls = probe.calls;
    expect(calls).toBeGreaterThan(0);
    expect(await boot()).toMatchObject({ to_rename: 1, pending: 0 });
    expect(probe.calls).toBe(calls);
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }) });
  });

  it('LibraryIndex instancié deux fois sur la même base : sans erreur, mêmes données', () => {
    const db = new DatabaseSync(':memory:');
    const a = new LibraryIndex(db);
    a.touch([{ path: 'x.mkv', size: 1, mtimeMs: 1 } as never], 'f');
    const b = new LibraryIndex(db);
    expect(b.pending(10)).toEqual(['x.mkv']);
  });

  it('sans index (pas de cache) : 503 et le reste fonctionne', async () => {
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }) });
    for (const [method, url] of [
      ['POST', '/api/index/scan'],
      ['GET', '/api/index/status'],
      ['GET', '/api/index/items?state=to_rename'],
      ['POST', '/api/index/ignore'],
      ['POST', '/api/index/unignore'],
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, url).toBe(503);
      expect(res.json()).toHaveProperty('error');
    }
    expect((await app.inject({ url: '/api/health' })).statusCode).toBe(200);
  });
});

describe('LibraryIndex : états conflict / duplicate sur une base existante', () => {
  const row = (db: DatabaseSync, path: string, state: string, destination: string | null) =>
    db
      .prepare("INSERT INTO files (path, size, mtime, state, destination, fmt_hash) VALUES (?, 1, 1, ?, ?, 'f')")
      .run(path, state, destination);

  it('base d’avant (lignes to_rename qui partagent une destination) : markDuplicates les classe sans rien perdre', () => {
    const db = new DatabaseSync(':memory:');
    new LibraryIndex(db); // schéma tel qu'avant : aucune colonne ajoutée, l'état est un simple TEXT
    row(db, 'a/A.mkv', 'to_rename', 'Films/Z (2020).mkv');
    row(db, 'b/B.mkv', 'to_rename', 'films/z (2020).MKV');
    row(db, 'c/C.mkv', 'to_rename', 'Films/Autre (2020).mkv');
    row(db, 'd/D.mkv', 'conflict', 'Films/Existe (2020).mkv');
    const index = new LibraryIndex(db);
    index.markDuplicates();
    expect(index.counts()).toMatchObject({ duplicate: 2, to_rename: 1, conflict: 1 });
    expect(index.list('duplicate', undefined, 10).items.map((i) => [i.source, i.destination, i.duplicateOf])).toEqual([
      ['a/A.mkv', 'Films/Z (2020).mkv', ['b/B.mkv']],
      ['b/B.mkv', 'films/z (2020).MKV', ['a/A.mkv']],
    ]);
    expect(index.list('conflict', undefined, 10).items).toEqual([
      expect.objectContaining({ source: 'd/D.mkv', status: 'conflict', destination: 'Films/Existe (2020).mkv' }),
    ]);
    index.markDuplicates(); // idempotent
    expect(index.counts()).toMatchObject({ duplicate: 2, to_rename: 1 });
  });

  it('no_match et pending ne revendiquent aucune destination', () => {
    const db = new DatabaseSync(':memory:');
    const index = new LibraryIndex(db);
    row(db, 'a/A.mkv', 'to_rename', 'Films/Z.mkv');
    row(db, 'b/B.mkv', 'no_match', 'Films/Z.mkv');
    row(db, 'c/C.mkv', 'pending', null);
    index.markDuplicates();
    expect(index.counts()).toMatchObject({ duplicate: 0, to_rename: 1, no_match: 1, pending: 1 });
  });
});
