import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MediaMatch, MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { applyRenames } from '../src/core/rename.js';
import { buildApp } from '../src/server/app.js';
import { Indexer } from '../src/server/indexer.js';
import { LibraryIndex } from '../src/server/libraryIndex.js';

let tmp: string;
let n = 0;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'mf-age-'));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));
afterEach(() => vi.useRealTimers());

const MIN = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);

async function tree(files: Record<string, number>): Promise<string> {
  const root = path.join(tmp, `t${n++}`);
  for (const [f, minutesOld] of Object.entries(files)) {
    const abs = path.join(root, f);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, 'x');
    const d = ago(minutesOld);
    await utimes(abs, d, d);
  }
  return root;
}

function registry(counter: { calls: number }): ProviderRegistry {
  const make = (id: ProviderId): MetadataProvider => ({
    id,
    label: id,
    isConfigured: () => id === 'tmdb' || id === 'tvmaze',
    supports: () => true,
    search: async (q) => {
      counter.calls++;
      return [{ provider: id, id: 'x1', title: q.title, type: 'movie', ...(q.year ? { year: q.year } : {}) } satisfies MediaMatch];
    },
  });
  return new ProviderRegistry((['tmdb', 'tvmaze', 'anidb', 'omdb'] as const).map(make));
}

async function setup(files: Record<string, number>, env: Record<string, string> = {}) {
  const root = await tree(files);
  const counter = { calls: 0 };
  const db = new DatabaseSync(':memory:');
  const index = new LibraryIndex(db);
  const config = loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '10', ...env });
  const indexer = new Indexer(index, registry(counter), config, { warn: () => {}, error: () => {} });
  const run = async () => {
    expect(indexer.start()).toBe(true);
    await indexer.idle();
  };
  const states = () =>
    Object.fromEntries((db.prepare('SELECT path, state FROM files ORDER BY path').all() as { path: string; state: string }[]).map((r) => [r.path, r.state]));
  return { root, counter, db, index, indexer, run, states };
}

describe('LibraryIndex : seuil de mtime', () => {
  it('mtime exactement au seuil : éligible ; une ms au-delà : trop récent', () => {
    const db = new DatabaseSync(':memory:');
    const index = new LibraryIndex(db);
    const add = (p: string, mtime: number) =>
      db.prepare("INSERT INTO files (path, size, mtime, state, fmt_hash) VALUES (?, 1, ?, 'pending', 'f')").run(p, mtime);
    add('a', 999);
    add('b', 1000);
    add('c', 1001);
    expect(index.pending(10, 1000)).toEqual(['a', 'b']);
    expect(index.countTooRecent(1000)).toBe(1);
    expect(index.pending(10)).toEqual(['a', 'b', 'c']); // sans seuil : tout est éligible
  });
});

describe('applyRenames : seuil de mtime', () => {
  it('âge exactement égal à minAgeMs : accepté ; une ms de moins, ou mtime dans le futur : refusé', async () => {
    const root = await tree({ 'v/a.mkv': 0, 'v/b.mkv': 0, 'v/c.mkv': 0 });
    const T = 1_900_000_000_000; // ms, multiple de 1000 pour que utimes (secondes) soit exact
    const set = (f: string, ms: number) => utimes(path.join(root, f), new Date(ms), new Date(ms));
    await set('v/a.mkv', T - 10 * MIN);
    await set('v/b.mkv', T - 10 * MIN + 1000); // 1 s trop jeune
    await set('v/c.mkv', T + 3_600_000); // horloge décalée : futur
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T);
    const res = await applyRenames(
      root,
      [
        { from: 'v/a.mkv', to: 'Films/A (2000).mkv' },
        { from: 'v/b.mkv', to: 'Films/B (2000).mkv' },
        { from: 'v/c.mkv', to: 'Films/C (2000).mkv' },
      ],
      10 * MIN,
    );
    expect(res.map((r) => r.status)).toEqual(['renamed', 'error', 'error']);
    expect((await stat(path.join(root, 'v/b.mkv'))).isFile()).toBe(true);
    expect((await stat(path.join(root, 'v/c.mkv'))).isFile()).toBe(true);
  });

  it('minAgeMs = 0 : un fichier modifié dans le futur est tout de même déplacé', async () => {
    const root = await tree({ 'v/a.mkv': -60 });
    const [r] = await applyRenames(root, [{ from: 'v/a.mkv', to: 'Films/A (2000).mkv' }], 0);
    expect(r?.status).toBe('renamed');
  });
});

describe('Indexer : SCAN_MIN_AGE_MINUTES cas limites', () => {
  it('mtime dans le futur : traité comme trop récent (pending, aucun appel), puis vérifié quand il est ancien', async () => {
    const t = await setup({ 'v/Heat.1995.mkv': -120 });
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.mkv': 'pending' });
    expect(t.indexer.tooRecent).toBe(1);
    expect(t.counter.calls).toBe(0);
    expect(t.indexer.lastError).toBeNull();
    const d = ago(30);
    await utimes(path.join(t.root, 'v/Heat.1995.mkv'), d, d);
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.mkv': 'to_rename' });
    expect(t.indexer.tooRecent).toBe(0);
  });

  it('SCAN_MIN_AGE_MINUTES=0 : mtime dans le futur vérifié, tooRecent = 0', async () => {
    const t = await setup({ 'v/Heat.1995.mkv': -120 }, { SCAN_MIN_AGE_MINUTES: '0' });
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.mkv': 'to_rename' });
    expect(t.indexer.tooRecent).toBe(0);
  });

  it('drain avec mélange : anciens vérifiés lot par lot, récents laissés, compteurs cohérents, pas de boucle', async () => {
    const t = await setup(
      { 'a/A.1991.mkv': 60, 'b/B.1992.mkv': 0, 'c/C.1993.mkv': 60, 'd/D.1994.mkv': 0, 'e/E.1995.mkv': 60 },
      { SCAN_BATCH: '2' },
    );
    await t.run();
    expect(t.states()).toEqual({
      'a/A.1991.mkv': 'to_rename',
      'b/B.1992.mkv': 'pending',
      'c/C.1993.mkv': 'to_rename',
      'd/D.1994.mkv': 'pending',
      'e/E.1995.mkv': 'to_rename',
    });
    expect(t.indexer.tooRecent).toBe(2);
    expect(t.indexer.progress).toMatchObject({ found: 5, toVerify: 3, done: 3 });
    expect(t.indexer.lastError).toBeNull();
    const calls = t.counter.calls;
    await t.run(); // rien de nouveau : aucun appel, compteur recalculé
    expect(t.counter.calls).toBe(calls);
    expect(t.indexer.tooRecent).toBe(2);
  });

  it('tooRecent remis à zéro à chaque run, même si le run suivant ne trouve rien à faire', async () => {
    const t = await setup({ 'v/Heat.1995.mkv': 0 });
    await t.run();
    expect(t.indexer.tooRecent).toBe(1);
    await rm(path.join(t.root, 'v/Heat.1995.mkv'));
    await writeFile(path.join(t.root, 'v/Alien.1979.mkv'), 'x');
    const d = ago(60);
    await utimes(path.join(t.root, 'v/Alien.1979.mkv'), d, d);
    await t.run();
    expect(t.indexer.tooRecent).toBe(0);
    expect(t.states()).toEqual({ 'v/Alien.1979.mkv': 'to_rename' });
  });
});

describe('Doublons et fichiers trop récents', () => {
  it('un fichier récent qui viserait une destination déjà prise reste pending, le ok n’est pas rétrogradé ; doublon une fois mûr', async () => {
    const t = await setup({ 'vrac/Heat (1995).mkv': 60, 'vrac/Heat.1995.mkv': 0 });
    await t.run();
    expect(t.states()).toEqual({ 'vrac/Heat (1995).mkv': 'ok', 'vrac/Heat.1995.mkv': 'pending' });
    expect(t.index.list('duplicate', undefined, 10).items).toEqual([]);
    const d = ago(60);
    await utimes(path.join(t.root, 'vrac/Heat.1995.mkv'), d, d);
    await t.run();
    expect(t.states()).toEqual({ 'vrac/Heat (1995).mkv': 'ok', 'vrac/Heat.1995.mkv': 'duplicate' });
    expect(t.index.list('duplicate', undefined, 10).items[0]).toMatchObject({ duplicateOf: ['vrac/Heat (1995).mkv'] });
  });

  it('deux doublons anciens + un récent : le groupe des anciens est intact, le récent attend et n’apparaît dans aucun groupe', async () => {
    const t = await setup({ 'v/Heat.1995.mkv': 60, 'v/Heat.1995.720p.mkv': 60, 'v/Heat.1995.1080p.mkv': 0 });
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.1080p.mkv': 'pending', 'v/Heat.1995.720p.mkv': 'duplicate', 'v/Heat.1995.mkv': 'duplicate' });
    expect(t.index.list('duplicate', undefined, 10).items.map((i) => i.duplicateOf)).toEqual([['v/Heat.1995.mkv'], ['v/Heat.1995.720p.mkv']]);
    const d = ago(60);
    await utimes(path.join(t.root, 'v/Heat.1995.1080p.mkv'), d, d);
    await t.run();
    expect(Object.values(t.states())).toEqual(['duplicate', 'duplicate', 'duplicate']);
  });

  it('un des deux doublons est modifié (redevient récent) : l’autre est libéré et re-vérifié, sans disparaître', async () => {
    const t = await setup({ 'v/Heat.1995.mkv': 60, 'v/Heat.1995.720p.mkv': 60 });
    await t.run();
    expect(Object.values(t.states())).toEqual(['duplicate', 'duplicate']);
    await writeFile(path.join(t.root, 'v/Heat.1995.720p.mkv'), 'le téléchargement reprend');
    await t.run();
    expect(t.states()).toEqual({ 'v/Heat.1995.720p.mkv': 'pending', 'v/Heat.1995.mkv': 'to_rename' });
    expect(t.indexer.tooRecent).toBe(1);
  });
});

describe('API /api/rename/apply : lot mixte', () => {
  it('les anciens sont renommés, le récent est en erreur sans bloquer les suivants', async () => {
    const root = await tree({ 'v/Old1.1990.mkv': 60, 'v/New.1995.mkv': 0, 'v/Old2.2000.mkv': 60 });
    const app = await buildApp({
      config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '10' }),
      registry: registry({ calls: 0 }),
    });
    try {
      const operations = [
        { from: 'v/Old1.1990.mkv', to: 'Films/Old1 (1990).mkv' },
        { from: 'v/New.1995.mkv', to: 'Films/New (1995).mkv' },
        { from: 'v/Old2.2000.mkv', to: 'Films/Old2 (2000).mkv' },
      ];
      const res = await app.inject({ method: 'POST', url: '/api/rename/apply', payload: { operations } });
      expect(res.statusCode).toBe(200);
      const { results } = res.json() as { results: { from: string; status: string; error?: string }[] };
      expect(results.map((r) => [r.from, r.status])).toEqual([
        ['v/Old1.1990.mkv', 'renamed'],
        ['v/New.1995.mkv', 'error'],
        ['v/Old2.2000.mkv', 'renamed'],
      ]);
      expect(results[1]?.error).toContain('10 min');
      expect((await stat(path.join(root, 'v/New.1995.mkv'))).isFile()).toBe(true);
      expect((await stat(path.join(root, 'Films/Old2 (2000).mkv'))).isFile()).toBe(true);
    } finally {
      await app.close();
    }
  });
});
