import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ApiCache } from '../src/api/cache.js';
import type { MetadataProvider } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';

let tmp: string;
let n = 0;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'mf-scoped-'));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

const registry = () =>
  new ProviderRegistry(
    (['tmdb', 'tvmaze', 'anidb', 'omdb'] as const).map(
      (id): MetadataProvider => ({
        id,
        label: id,
        isConfigured: () => id === 'tmdb',
        supports: () => true,
        search: async (q) => [{ provider: id, id: 'm', title: q.title, type: 'movie', ...(q.year ? { year: q.year } : {}) }],
      }),
    ),
  );

describe('scan ciblé et lot de nettoyage par périmètre (HTTP)', () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  async function appWith(files: string[]) {
    const root = path.join(tmp, `t${n++}`);
    for (const f of files) {
      await mkdir(path.dirname(path.join(root, f)), { recursive: true });
      await writeFile(path.join(root, f), 'x');
    }
    const cache = new ApiCache(':memory:');
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0' }), registry: registry(), cache });
    const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) });
    const idle = async () => {
      for (let i = 0; i < 400 && (await app.inject({ url: '/api/index/status' })).json().running; i++) await new Promise((r) => setTimeout(r, 5));
    };
    const states = () => Object.fromEntries((cache.db.prepare('SELECT path, state FROM files ORDER BY path').all() as { path: string; state: string }[]).map((r) => [r.path, r.state]));
    const waitBatch = async () => {
      for (let i = 0; i < 400 && (await app.inject({ url: '/api/media/strip-quebec/batch' })).json().state === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
      return (await app.inject({ url: '/api/media/strip-quebec/batch' })).json();
    };
    return { root, cache, post, idle, states, waitBatch };
  }

  it('paths hors bibliothèques visibles : le scan ciblé passe, les fichiers hors périmètre ne sont pas touchés ni effacés', async () => {
    const t = await appWith(['Films/Heat.1995.mkv', 'Series/Show/Show.S01E01.mkv', 'Series/Other/Other.S01E01.mkv', 'Docs/Doc.2001.mkv']);
    await t.post('/api/index/scan');
    await t.idle();
    expect(Object.keys(t.states())).toHaveLength(4);
    expect((await app.inject({ method: 'PUT', url: '/api/index/visible-libraries', payload: { libraries: ['Films'] } })).statusCode).toBe(200);
    await rm(path.join(t.root, 'Docs/Doc.2001.mkv')); // disparu, hors périmètre : doit rester dans l'index
    await writeFile(path.join(t.root, 'Series/Show/Show.S01E02.mkv'), 'x');
    const res = await t.post('/api/index/scan', { paths: ['Series/Show'] });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ started: true });
    await t.idle();
    const s = t.states();
    expect(Object.keys(s)).toEqual(['Docs/Doc.2001.mkv', 'Films/Heat.1995.mkv', 'Series/Other/Other.S01E01.mkv', 'Series/Show/Show.S01E01.mkv', 'Series/Show/Show.S01E02.mkv']);
  });

  it('chemins invalides : 400 et rien ne démarre', async () => {
    const t = await appWith(['Films/Heat.1995.mkv', 'Films/notes.txt']);
    const bad: unknown[] = [['..'], ['../x'], ['Films/../..'], ['/abs'], ['Films//x'], ['Nope'], ['Films/ghost.mkv'], ['Films/notes.txt'], ['.'], [''], [], ['Films', '../x'], 'Films', [1], Array(101).fill('Films')];
    for (const paths of bad) {
      const res = await t.post('/api/index/scan', { paths } as object);
      expect(res.statusCode, JSON.stringify(paths).slice(0, 60)).toBe(400);
    }
    expect((await app.inject({ url: '/api/index/status' })).json()).toMatchObject({ running: false, found: 0, startedAt: null });
    expect(t.states()).toEqual({});
  });

  it('la racine elle-même n’est pas un périmètre valide', async () => {
    const t = await appWith(['Films/Heat.1995.mkv']);
    for (const paths of [['.'], ['./'], ['Films/..']]) expect((await t.post('/api/index/scan', { paths })).statusCode, JSON.stringify(paths)).toBe(400);
    expect((await app.inject({ url: '/api/index/status' })).json().running).toBe(false);
  });

  it('lot depuis l’index : `prefix` restreint au périmètre, et il est ignoré quand `paths` est fourni', async () => {
    const t = await appWith(['Series/A/1 (2001).mkv', 'Series/A 2/2 (2002).mkv', 'Films/3 (2003).mkv']);
    await t.post('/api/index/scan');
    await t.idle();
    t.cache.db.prepare('UPDATE files SET tracks_to_remove = 1, probed_at = ?').run(Date.now());
    const names = (snap: { items: { path: string }[] }) => snap.items.map((i) => i.path);

    expect((await t.post('/api/media/strip-quebec/batch', { fromIndex: true, prefix: 'Series' })).json()).toEqual({ started: true, total: 2 });
    expect(names(await t.waitBatch()).sort()).toEqual(['Series/A 2/2 (2002).mkv', 'Series/A/1 (2001).mkv']);

    // `paths` : le lot suit `paths`, pas `prefix`.
    const res = await t.post('/api/media/strip-quebec/batch', { paths: ['Films/3 (2003).mkv'], prefix: 'Series' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ started: true, total: 1 });
    expect(names(await t.waitBatch())).toEqual(['Films/3 (2003).mkv']);

    // Périmètre sans rien à nettoyer : pas de lot.
    expect((await t.post('/api/media/strip-quebec/batch', { fromIndex: true, prefix: 'Nope' })).json()).toEqual({ started: false, total: 0 });
    for (const prefix of ['..', '/abs', 'a//b', 'a/../b']) expect((await t.post('/api/media/strip-quebec/batch', { fromIndex: true, prefix })).statusCode, prefix).toBe(400);
  });
});
