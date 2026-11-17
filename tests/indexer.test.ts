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
  return new ProviderRegistry((['tmdb', 'tvmaze', 'anidb', 'omdb'] as const).map(make));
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
    loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, ...env, ...extra });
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
    expect(t.row('vrac/Heat.1995.1080p.mkv')).toMatchObject({ state: 'to_rename', destination: 'Films/Heat (1995).mkv' });
    expect((await stat(path.join(t.root, 'vrac/Heat.1995.1080p.mkv'))).isFile()).toBe(true);
  });

  it('destination déjà occupée : conflict', async () => {
    const t = await setup(['Films/Heat (1995).mkv', 'vrac/Heat.1995.1080p.mkv']);
    await t.run();
    expect(t.states()).toEqual({ 'Films/Heat (1995).mkv': 'ok', 'vrac/Heat.1995.1080p.mkv': 'conflict' });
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
    const other = new Indexer(t.index, t.registry, t.config({ MOVIE_FORMAT: 'Cinema/{title} ({year})' }), log);
    await t.run(other);
    expect(t.probe.calls).toBe(before + 1);
    expect(t.row('Films/Heat (1995).mkv')).toMatchObject({ state: 'to_rename', destination: 'Cinema/Heat (1995).mkv' });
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

  it('SCAN_BATCH respecté : le reste attend le run suivant', async () => {
    const t = await setup(['a/A.1991.mkv', 'a/B.1992.mkv', 'a/C.1993.mkv', 'a/D.1994.mkv', 'a/E.1995.mkv'], { SCAN_BATCH: '2' });
    const pending = () => Object.values(t.states()).filter((s) => s === 'pending').length;
    await t.run();
    expect(pending()).toBe(3);
    await t.run();
    expect(pending()).toBe(1);
    await t.run();
    expect(pending()).toBe(0);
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
      config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }),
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
    const t = await appWith(['Films/Heat (1995).mkv', 'vrac/Alien.1979.mkv', 'vrac/Heat.1995.mkv']);
    expect((await t.status()).counts).toEqual({ pending: 0, ok: 0, to_rename: 0, no_match: 0, conflict: 0, ignored: 0 });
    expect(await t.status()).toMatchObject({ phase: null, found: 0, toVerify: 0, startedAt: null, updatedAt: null });
    const res = await t.scan();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ started: true });
    const st = await t.status();
    expect(st).toMatchObject({ running: false, counts: { ok: 1, to_rename: 1, conflict: 1 }, lastError: null });
    expect(st.lastRunAt).toBeTypeOf('number');
    expect(st).toMatchObject({ phase: null, found: 3, toVerify: 3, startedAt: expect.any(Number), updatedAt: expect.any(Number) });

    const list = (await app.inject({ url: '/api/index/items?state=to_rename' })).json();
    expect(list).toEqual({
      items: [
        {
          source: 'vrac/Alien.1979.mkv',
          status: 'ready',
          destination: 'Films/Alien (1979).mkv',
          match: expect.objectContaining({ provider: 'tmdb', title: 'Alien', score: 1 }),
        },
      ],
      next: null,
    });
    const conflict = (await app.inject({ url: '/api/index/items?state=conflict' })).json();
    expect(conflict.items[0]).toMatchObject({ source: 'vrac/Heat.1995.mkv', status: 'conflict', destination: 'Films/Heat (1995).mkv' });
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

  it('apply : supprime les lignes de from et to, le prochain scan les re-vérifie', async () => {
    const t = await appWith(['vrac/Heat.1995.mkv', 'vrac/Alien.1979.mkv']);
    await t.scan();
    expect((await t.status()).counts).toMatchObject({ to_rename: 2 });
    const res = await app.inject({
      method: 'POST',
      url: '/api/rename/apply',
      payload: { operations: [{ from: 'vrac/Heat.1995.mkv', to: 'Films/Heat (1995).mkv' }] },
    });
    expect(res.json().results[0].status).toBe('renamed');
    expect((await t.status()).counts).toMatchObject({ to_rename: 1 });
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

  it('fermeture du serveur en plein run : le run finit avant la fermeture de la base, sans erreur', async () => {
    const root = await tree(['a/Heat.1995.mkv']);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inSearch = new Promise<void>((r) => (entered = r));
    const slow = new ProviderRegistry(
      (['tmdb', 'tvmaze', 'anidb', 'omdb'] as const).map((id) => ({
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
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }), registry: slow, cache });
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
      const a = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }), registry: fakeRegistry(probe), cache: new ApiCache(file) });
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
