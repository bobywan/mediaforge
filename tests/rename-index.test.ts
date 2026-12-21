import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ApiCache } from '../src/api/cache.js';
import { loadConfig } from '../src/config/env.js';
import { applyRenames } from '../src/core/rename.js';
import { buildApp } from '../src/server/app.js';
import { LibraryIndex } from '../src/server/libraryIndex.js';
import { ProbeCache } from '../src/server/probeCache.js';

let app: FastifyInstance | undefined;
afterEach(() => app?.close());

const SRC = 'Films/a.mkv';
const DEST = 'Films/A (2020).mkv';

/** Application sur une vraie racine ; le fichier SRC est indexé (vérifié, à renommer en DEST) puis, si `stripped`, « nettoyé par nous ». */
async function setup(opts: { stripped?: boolean; ageMinutes?: number } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'mf-ridx-'));
  mkdirSync(path.join(root, 'Films'));
  writeFileSync(path.join(root, SRC), 'x');
  const t = new Date(Date.now() - (opts.ageMinutes ?? 0) * 60_000);
  utimesSync(path.join(root, SRC), t, t);
  const cache = new ApiCache(':memory:');
  const config = loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '10' });
  app = await buildApp({ config, cache });
  const index = new LibraryIndex(cache.db); // même base que l'application
  const probes = new ProbeCache(cache.db);
  const size = 1;
  const mtimeMs = Math.floor(t.getTime());
  index.touch([{ name: 'a.mkv', path: SRC, type: 'file', size, mtimeMs }], 'f');
  index.resolve(new Map([[SRC, { state: 'to_rename', destination: DEST, match: { provider: 'tmdb', id: '1', title: 'A', type: 'movie', score: 1 } }]]), 'f');
  probes.set(SRC, size, mtimeMs, 0);
  if (opts.stripped) index.restat(SRC, size, mtimeMs); // ce que fait `onStripped`
  const rename = (from: string, to: string, undo = false) => app!.inject({ method: 'POST', url: '/api/rename/apply', payload: { operations: [{ from, to }], undo } });
  const row = (p: string) => cache.db.prepare('SELECT path, state, destination FROM files WHERE path = ?').get(p) as { path: string; state: string; destination: string | null } | undefined;
  const probe = (p: string) => cache.db.prepare('SELECT path FROM probes WHERE path = ?').get(p);
  return { root, index, row, probe, rename };
}

describe('renommage d’un fichier que MediaForge vient de nettoyer', () => {
  it('fichier récent mais écrit par le nettoyage : renommé', async () => {
    const t = await setup({ stripped: true });
    expect((await t.rename(SRC, DEST)).json().results[0].status).toBe('renamed');
  });

  it('fichier récent non nettoyé par nous : toujours protégé', async () => {
    const t = await setup();
    const r = (await t.rename(SRC, DEST)).json().results[0];
    expect(r.status).toBe('error');
    expect(r.error).toMatch(/moins de 10 min/);
  });

  it('fichier nettoyé puis modifié par autre chose (taille ou date différente) : protégé de nouveau', async () => {
    const t = await setup({ stripped: true });
    const later = new Date(Date.now() + 5000);
    utimesSync(path.join(t.root, SRC), later, later);
    expect((await t.rename(SRC, DEST)).json().results[0].status).toBe('error');
  });

  it('core : le prédicat reçoit chemin, taille et date ; faux = garde d’âge appliquée', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'mf-ridx-core-'));
    writeFileSync(path.join(root, 'v.mkv'), 'abc');
    const seen: unknown[][] = [];
    const [no] = await applyRenames(root, [{ from: 'v.mkv', to: 'w.mkv' }], 3_600_000, (...a) => (seen.push(a), false));
    expect(no?.status).toBe('error');
    expect(seen[0]?.slice(0, 2)).toEqual(['v.mkv', 3]);
    const [yes] = await applyRenames(root, [{ from: 'v.mkv', to: 'w.mkv' }], 3_600_000, () => true);
    expect(yes?.status).toBe('renamed');
  });

  it('indexeur : une ligne `pending` nettoyée par nous n’est pas « trop récente »', () => {
    const db = new ApiCache(':memory:').db;
    const index = new LibraryIndex(db);
    const now = Date.now();
    index.touch([{ name: 'a', path: 'a.mkv', type: 'file', size: 1, mtimeMs: now }, { name: 'b', path: 'b.mkv', type: 'file', size: 1, mtimeMs: now }], 'f');
    index.restat('a.mkv', 1, now);
    const limit = now - 600_000;
    expect(index.pending(10, limit)).toEqual(['a.mkv']);
    expect(index.countTooRecent(limit)).toBe(1);
    // Le fichier modifié ensuite par autre chose perd l'exemption.
    index.touch([{ name: 'a', path: 'a.mkv', type: 'file', size: 2, mtimeMs: now + 1000 }], 'f');
    expect(index.pending(10, limit)).toEqual([]);
  });
});

describe('liste scannée mise à jour après un renommage', () => {
  it('la ligne d’index et la sonde suivent le fichier, état `ok`, sans nouveau scan', async () => {
    const t = await setup({ stripped: true });
    await t.rename(SRC, DEST);
    expect(t.row(SRC)).toBeUndefined();
    expect(t.row(DEST)).toEqual({ path: DEST, state: 'ok', destination: DEST });
    expect(t.probe(SRC)).toBeUndefined();
    expect(t.probe(DEST)).toBeDefined();
    // L'exemption suit aussi le fichier : on peut le renommer encore juste après.
    expect((await t.rename(DEST, 'Films/B (2020).mkv')).json().results[0].status).toBe('renamed');
  });

  it('l’annulation remet la ligne sous l’ancien nom, à renommer de nouveau', async () => {
    const t = await setup({ stripped: true });
    await t.rename(SRC, DEST);
    await t.rename(DEST, SRC, true);
    expect(t.row(DEST)).toBeUndefined();
    expect(t.row(SRC)).toEqual({ path: SRC, state: 'to_rename', destination: DEST });
  });

  it('source absente de l’index : rien n’est inventé', async () => {
    const t = await setup({ stripped: true });
    t.index.forget([SRC]);
    await t.rename(SRC, DEST);
    expect(t.row(DEST)).toBeUndefined();
  });

  it('renommage refusé : la ligne reste où elle est', async () => {
    const t = await setup();
    await t.rename(SRC, DEST);
    expect(t.row(SRC)?.state).toBe('to_rename');
  });
});
