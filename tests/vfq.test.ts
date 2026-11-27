import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiCache } from '../src/api/cache.js';
import type { MetadataProvider } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { LibraryPathError } from '../src/core/library.js';
import * as probeModule from '../src/core/media/probe.js';
import { DETECTION_VERSION, MediaToolError, probeTracks, type Track } from '../src/core/media/probe.js';
import { planStrip, stripQuebecAudio, type StripResult } from '../src/core/media/strip.js';
import { AnalysisJob } from '../src/server/analysisJob.js';
import { buildApp } from '../src/server/app.js';
import { LibraryIndex } from '../src/server/libraryIndex.js';
import { ProbeCache } from '../src/server/probeCache.js';
import { StripBatchJob } from '../src/server/stripBatch.js';
import { ENCANTO_AUDIOS, ENCANTO_SUBS, makeMultiMkv } from './mkv.js';

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((b) => spawnSync(b, ['-version']).status === 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const probeSpy = vi.spyOn(probeModule, 'probeTracks');

let tmp: string;
const srt = () => path.join(tmp, 'sub.srt');
const withVfq = () => path.join(tmp, 'master-vfq.mkv');
const withoutVfq = () => path.join(tmp, 'master-novfq.mkv');

/** mkv de test : vidéo, audio eng, audio fre « VFF TrueFrench », (avec VFQ) audio fre « Francais Canadien VFQ », sous-titre fre. */
function makeMkv(file: string, withVfq = true): void {
  const args = ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=550:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=1', '-i', srt()];
  const maps = ['-map', '0', '-map', '1', '-map', '2', ...(withVfq ? ['-map', '3'] : []), '-map', '4'];
  const meta = ['-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=fre', '-metadata:s:a:1', 'title=VFF TrueFrench', '-metadata:s:a:2', 'language=fre', '-metadata:s:a:2', 'title=Francais Canadien VFQ', '-metadata:s:s:0', 'language=fre', ...(withVfq ? ['-disposition:a:0', '0', '-disposition:a:2', 'default'] : [])];
  const res = spawnSync('ffmpeg', [...args, ...maps, '-c:v', 'mpeg4', '-c:a', 'aac', '-c:s', 'srt', ...meta, file]);
  if (res.status !== 0) throw new Error(`ffmpeg: ${res.stderr}`);
}

const provider: MetadataProvider = {
  id: 'tvmaze',
  label: 'tvmaze',
  isConfigured: () => true,
  supports: () => true,
  search: async (q) => [{ provider: 'tvmaze', id: '1', title: q.title, type: 'series' }],
  getEpisode: async (_sid, season, episode) => ({ season, episode, title: `Titre ${episode}` }),
};

const mkJob = (mediaRoot: string, probes = new ProbeCache(), log: { warn: (o: object, m?: string) => void } = { warn: () => {} }) =>
  new AnalysisJob(new ProviderRegistry([provider]), { mediaRoot, maxScanDepth: 5, stripOtherLanguages: true }, log, probes);

async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const v = await read();
    if (ok(v)) return v;
    await sleep(25);
  }
  throw new Error('délai dépassé');
}

let scanRoot: string;
let batchRoot: string;
let app: FastifyInstance;
let cache: ApiCache;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'mf-vfq-'));
  scanRoot = path.join(tmp, 'scan');
  batchRoot = path.join(tmp, 'batch');
  await mkdir(path.join(scanRoot), { recursive: true });
  await mkdir(path.join(batchRoot, 'Films'), { recursive: true });
  await writeFile(srt(), '1\n00:00:00,000 --> 00:00:00,800\nHello\n');
  for (const r of [scanRoot, path.join(batchRoot, 'Films')]) {
    await writeFile(path.join(r, 'junk.mkv'), 'pas une video');
    await writeFile(path.join(r, 'notes.txt'), 'x');
  }
  await mkdir(path.join(tmp, 'plain'));
  for (const n of ['p1.mkv', 'p2.mkv', 'p3.mkv']) await writeFile(path.join(tmp, 'plain', n), 'x');
  await writeFile(path.join(tmp, 'secret.mkv'), 'x');
  await symlink(path.join(tmp, 'secret.mkv'), path.join(batchRoot, 'evasion.mkv'));
  if (hasFfmpeg) {
    // Deux seuls remux ffmpeg (coûteux, et la suite tourne en parallèle) ; les autres fichiers en sont des copies.
    makeMkv(withVfq(), true);
    makeMkv(withoutVfq(), false);
    for (const f of [path.join(scanRoot, 'A.mkv'), path.join(batchRoot, 'Films', 'Movie.mkv'), path.join(batchRoot, 'Films', 'Fresh.mkv')]) await copyFile(withVfq(), f);
    for (const f of [path.join(scanRoot, 'B.mkv'), path.join(batchRoot, 'Films', 'NoVfq.mkv')]) await copyFile(withoutVfq(), f);
  }
  // Fichiers générés = « récents » : ancienneté simulée sauf Fresh.mkv (garde SCAN_MIN_AGE_MINUTES).
  const old = new Date(Date.now() - 3600_000);
  for (const f of ['Movie.mkv', 'NoVfq.mkv', 'junk.mkv']) await utimes(path.join(batchRoot, 'Films', f), old, old).catch(() => {});
  cache = new ApiCache(':memory:');
  app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: batchRoot, SCAN_MIN_AGE_MINUTES: '10' }), registry: new ProviderRegistry([provider]), cache });
});
afterAll(async () => {
  await app.close();
  await rm(tmp, { recursive: true, force: true });
});
afterEach(() => probeSpy.mockClear());

describe('MediaToolError.noop', () => {
  const t = (index: number, type: Track['type'], quebec: boolean): Track => ({ index, type, codec: 'x', language: 'fre', title: null, default: false, quebec, remove: quebec ? 'vfq' : null });
  it('seuls les refus « rien à retirer » sont noop, pas un fichier illisible', () => {
    expect(() => planStrip([t(0, 'audio', false)])).toThrowError(expect.objectContaining({ status: 422, noop: true }));
    expect(() => planStrip([t(0, 'audio', true)])).toThrowError(expect.objectContaining({ status: 422, noop: true }));
    expect(new MediaToolError('x', 422).noop).toBe(false);
  });
});

describe('détection VFQ dans l’analyse', () => {
  it.skipIf(!hasFfmpeg)('expose vfq / vfqTracks / vfqError sans faire échouer le scan', async () => {
    const job = mkJob(scanRoot);
    job.start({ dir: '' });
    await job.idle();
    const snap = job.snapshot(0);
    expect(snap).toMatchObject({ total: 3, done: 3, error: null, vfqUnavailable: null });
    const by = Object.fromEntries(snap.items.map((i) => [i.path, i]));
    expect(by['A.mkv']).toMatchObject({ vfq: true, vfqTracks: 1, vfqError: null });
    expect(by['B.mkv']).toMatchObject({ vfq: false, vfqTracks: 0, vfqError: null });
    expect(by['junk.mkv']).toMatchObject({ vfq: false, vfqTracks: 0, vfqError: 'Fichier illisible par ffprobe.' });
  });

  it.skipIf(!hasFfmpeg)('cache de sonde : fichier inchangé non re-sondé (même après redémarrage), fichier modifié re-sondé', async () => {
    const db = new DatabaseSync(':memory:');
    const run = async (probes: ProbeCache) => {
      const job = mkJob(scanRoot, probes);
      job.start({ dir: '' });
      await job.idle();
      return Object.fromEntries(job.snapshot(0).items.map((i) => [i.path, i]));
    };
    const first = await run(new ProbeCache(db));
    expect(probeSpy).toHaveBeenCalledTimes(3);
    probeSpy.mockClear();
    // Nouvelle instance sur la même base = redémarrage : seul le fichier illisible (échec jamais mémorisé) est re-sondé.
    const second = await run(new ProbeCache(db));
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(second['A.mkv']).toMatchObject({ vfq: true, vfqTracks: 1 });
    expect(second['B.mkv']).toMatchObject({ vfq: false });
    expect(first['A.mkv']!.vfq).toBe(true);

    await copyFile(withVfq(), path.join(scanRoot, 'B.mkv')); // modifié : nouvelle taille et date
    probeSpy.mockClear();
    const third = await run(new ProbeCache(db));
    expect(probeSpy.mock.calls.map((c) => path.basename(c[0])).sort()).toEqual(['B.mkv', 'junk.mkv']);
    expect(third['B.mkv']).toMatchObject({ vfq: true, vfqTracks: 1 });
  });

  it('chemin non vidéo ou introuvable : pas de sonde, pas d’erreur', async () => {
    const job = mkJob(scanRoot);
    job.start({ paths: ['notes.txt', 'ghost.mkv'] });
    await job.idle();
    expect(job.snapshot(0).items).toEqual([
      expect.objectContaining({ path: 'notes.txt', vfq: false, vfqTracks: 0, vfqError: null }),
      expect.objectContaining({ path: 'ghost.mkv', vfq: false, vfqTracks: 0, vfqError: null }),
    ]);
    expect(probeSpy).not.toHaveBeenCalled();
  });

  it('ffprobe absent : le scan continue, signalé une seule fois, sans erreur par fichier', async () => {
    const warn = vi.fn();
    const job = mkJob(path.join(tmp, 'plain'), new ProbeCache(), { warn });
    vi.stubEnv('PATH', '/nonexistent');
    try {
      job.start({ dir: '' });
      await job.idle();
    } finally {
      vi.unstubAllEnvs();
    }
    const snap = job.snapshot(0);
    expect(snap).toMatchObject({ total: snap.items.length, done: snap.items.length, error: null, vfqUnavailable: expect.stringContaining('ffprobe') });
    expect(snap.items).toHaveLength(3);
    expect(snap.items.every((i) => !i.vfq && i.vfqError === null)).toBe(true);
    expect(warn.mock.calls.filter(([, msg]) => String(msg).includes('VFQ'))).toHaveLength(1);
    expect(probeSpy).toHaveBeenCalledTimes(1); // coupée après le premier échec
    // Un nouveau job réessaie (ffprobe peut avoir été installé entre-temps).
    job.start({ paths: ['ghost.mkv'] });
    await job.idle();
    expect(job.snapshot(0).vfqUnavailable).toBeNull();
  });
});

describe('version de détection du cache de sonde', () => {
  const rowOf = (db: DatabaseSync) => db.prepare("SELECT vfq_tracks, detection FROM probes WHERE path = 'A.mkv'").get();

  it.skipIf(!hasFfmpeg)('table d’avant la version (colonne absente) : migrée, ses lignes sont re-sondées puis remplacées', async () => {
    const file = path.join(scanRoot, 'A.mkv');
    const { size, mtimeMs } = await stat(file);
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE probes (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, vfq_tracks INTEGER NOT NULL)');
    db.prepare("INSERT INTO probes VALUES ('A.mkv', ?, ?, 0)").run(size, Math.floor(mtimeMs)); // ancienne règle : « 0 piste VFQ », même taille et date
    const probes = new ProbeCache(db);
    expect(rowOf(db)).toMatchObject({ vfq_tracks: 0, detection: 1 }); // lignes d'avant la version : valeur par défaut de la colonne ajoutée
    expect(await probes.vfqTracks('A.mkv', file, size, mtimeMs)).toBe(1);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(rowOf(db)).toEqual({ vfq_tracks: 1, detection: DETECTION_VERSION });
    expect(await probes.vfqTracks('A.mkv', file, size, mtimeMs)).toBe(1);
    expect(probeSpy).toHaveBeenCalledTimes(1); // la ligne à jour est servie par le cache
    expect(() => new ProbeCache(db)).not.toThrow(); // migration idempotente
  });

  it.skipIf(!hasFfmpeg)('ligne d’une autre version dans une table déjà migrée : ignorée', async () => {
    const file = path.join(scanRoot, 'A.mkv');
    const { size, mtimeMs } = await stat(file);
    const db = new DatabaseSync(':memory:');
    const probes = new ProbeCache(db);
    probes.set('A.mkv', size, mtimeMs, 0);
    db.prepare("UPDATE probes SET detection = ? WHERE path = 'A.mkv'").run(DETECTION_VERSION - 1);
    expect(await probes.vfqTracks('A.mkv', file, size, mtimeMs)).toBe(1);
    expect(probeSpy).toHaveBeenCalledTimes(1);
  });
});

describe.skipIf(!hasFfmpeg)('fichier type Encanto : scan et lot', () => {
  let dir: string;
  beforeAll(async () => {
    dir = path.join(tmp, 'encanto');
    await makeMultiMkv(path.join(dir, 'Encanto.mkv'), ENCANTO_AUDIOS, ENCANTO_SUBS);
    await copyFile(withoutVfq(), path.join(dir, 'Propre.mkv'));
  });

  it('le scan compte audio VFQ + sous-titres VFQ + audiodescription', async () => {
    const job = mkJob(dir);
    job.start({ dir: '' });
    await job.idle();
    const by = Object.fromEntries(job.snapshot(0).items.map((i) => [i.path, i]));
    expect(by['Encanto.mkv']).toMatchObject({ vfq: true, vfqTracks: 4, vfqError: null });
    expect(by['Propre.mkv']).toMatchObject({ vfq: false, vfqTracks: 0 });
  });

  it('un fichier dont le retrait serait refusé (VFQ + audiodescription seuls) n’est pas « à nettoyer »', async () => {
    const refused = path.join(tmp, 'refuse');
    await makeMultiMkv(path.join(refused, 'SansVO.mkv'), [{ language: 'fre', title: 'Français (VFQ)', disposition: 'default' }, { language: 'eng', disposition: 'visual_impaired' }], [{ language: 'fre', title: 'Français (VFQ)' }]);
    const job = mkJob(refused);
    job.start({ dir: '' });
    await job.idle();
    expect(job.snapshot(0).items[0]).toMatchObject({ path: 'SansVO.mkv', vfq: false, vfqTracks: 0, vfqError: null });
  });

  it('lot réel : le fichier est nettoyé, le propre est ignoré, la VFF et la VO restent', async () => {
    const batch = new StripBatchJob((rel) => stripQuebecAudio(path.join(dir, rel)), { warn: () => {} });
    expect(batch.start(['Encanto.mkv', 'Propre.mkv'])).toBe(true);
    await batch.idle();
    const snap = batch.snapshot();
    expect(snap.items.map((i) => i.status)).toEqual(['ok', 'skipped']);
    const tracks = (await probeTracks(path.join(dir, 'Encanto.mkv'))).tracks;
    expect(tracks.filter((x) => x.type !== 'video').map((x) => x.title)).toEqual(['Français (VFF)', 'English', 'Français (VFF)', 'Français Forcé (VFF)']);
    const job = mkJob(dir);
    job.start({ dir: '' });
    await job.idle();
    expect(job.snapshot(0).items.every((i) => !i.vfq)).toBe(true);
  });
});

describe('StripBatchJob', () => {
  const ok = (before: number, after: number): StripResult => ({ dryRun: false, removed: [], kept: [], bytesBefore: before, bytesAfter: after });
  const log = { warn: vi.fn() };

  it('état initial idle ; cancel sans lot : false', () => {
    const job = new StripBatchJob(async () => ok(1, 1), log);
    expect(job.snapshot()).toEqual({ state: 'idle', cancelRequested: false, total: 0, done: 0, failed: 0, current: null, bytesSaved: 0, items: [] });
    expect(job.cancel()).toBe(false);
  });

  it('une erreur ou un refus n’arrête pas le lot ; classement ok / skipped / error', async () => {
    const strip = async (rel: string): Promise<StripResult> => {
      switch (rel) {
        case 'noop': throw new MediaToolError('rien à retirer', 422, { noop: true });
        case 'young': throw new MediaToolError('trop récent', 409);
        case 'unreadable': throw new MediaToolError('illisible', 422);
        case 'gone': throw new LibraryPathError('Dossier introuvable.', 404);
        case 'boom': throw new Error(`secret ${tmp}`);
        default: return ok(1000, 400);
      }
    };
    const job = new StripBatchJob(strip, log);
    expect(job.start(['a', 'noop', 'young', 'unreadable', 'gone', 'boom', 'z'])).toBe(true);
    await job.idle();
    const s = job.snapshot();
    expect(s).toMatchObject({ state: 'done', total: 7, done: 7, failed: 3, current: null, bytesSaved: 1200 });
    expect(s.items.map((i) => i.status)).toEqual(['ok', 'skipped', 'skipped', 'error', 'error', 'error', 'ok']);
    expect(s.items[0]).toMatchObject({ bytesBefore: 1000, bytesAfter: 400 });
    expect(s.items.map((i) => i.error)).toEqual([undefined, 'rien à retirer', 'trop récent', 'illisible', 'Dossier introuvable.', 'Échec du retrait.', undefined]);
    expect(JSON.stringify(s)).not.toContain(tmp);
  });

  it('annulation : finit le fichier en cours, ne démarre pas le suivant ; un lot déjà en cours refuse un second', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const seen: string[] = [];
    const job = new StripBatchJob(async (rel) => {
      seen.push(rel);
      await gate;
      return ok(10, 5);
    }, log);
    expect(job.start(['a', 'b', 'c'])).toBe(true);
    expect(job.start(['x'])).toBe(false);
    await sleep(5);
    expect(job.snapshot()).toMatchObject({ state: 'running', current: 'a', done: 0 });
    expect(job.snapshot().items.map((i) => i.status)).toEqual(['running', 'pending', 'pending']);
    expect(job.cancel()).toBe(true);
    expect(job.snapshot()).toMatchObject({ state: 'running', cancelRequested: true });
    open();
    await job.idle();
    expect(seen).toEqual(['a']);
    expect(job.snapshot()).toMatchObject({ state: 'cancelled', done: 1, total: 3, current: null, bytesSaved: 5 });
    expect(job.snapshot().items.map((i) => i.status)).toEqual(['ok', 'pending', 'pending']);
    // Un nouveau lot remplace l'état précédent.
    expect(job.start(['d'])).toBe(true);
    await job.idle();
    expect(job.snapshot()).toMatchObject({ state: 'done', total: 1 });
  });

  it('shutdown : attend le fichier en cours et refuse un nouveau lot', async () => {
    const job = new StripBatchJob(async () => ok(2, 1), log);
    job.start(['a', 'b']);
    await job.shutdown();
    expect(job.snapshot().state).toBe('cancelled');
    expect(job.start(['c'])).toBe(false);
  });
});

describe('LibraryIndex.restat', () => {
  it('met à jour taille et date sans changer le verdict', () => {
    const db = new DatabaseSync(':memory:');
    const index = new LibraryIndex(db);
    db.prepare("INSERT INTO files (path, size, mtime, state) VALUES ('a.mkv', 1, 1, 'ok')").run();
    index.restat('a.mkv', 500, 1234.7);
    expect(db.prepare('SELECT size, mtime, state FROM files').get()).toMatchObject({ size: 500, mtime: 1234, state: 'ok' });
  });
});

describe('routes /api/media/strip-quebec/batch', () => {
  const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/media/strip-quebec/batch', payload });
  const get = async () => (await app.inject({ method: 'GET', url: '/api/media/strip-quebec/batch' })).json();
  const finished = () => until(get, (s) => s.state !== 'running');

  it('état initial idle', async () => {
    expect(await get()).toEqual({ state: 'idle', cancelRequested: false, total: 0, done: 0, failed: 0, current: null, bytesSaved: 0, items: [] });
  });

  it('chemins invalides : 400/404, le lot entier est refusé et rien ne démarre', async () => {
    const bad: [string[], number][] = [
      [['Films/junk.mkv', '../secret.mkv'], 400],
      [['/etc/passwd'], 400],
      [['Films//x.mkv'], 400],
      [['evasion.mkv'], 400],
      [['Films/notes.txt'], 400],
      [['Films'], 400],
      [['Films/absent.mkv'], 404],
    ];
    for (const [paths, code] of bad) expect((await post({ paths })).statusCode, paths.join()).toBe(code);
    expect((await post({ paths: ['Films/absent.mkv'] })).json().error).not.toContain(tmp);
    expect((await post({ paths: [] })).statusCode).toBe(400);
    expect((await post({})).statusCode).toBe(400);
    expect((await post({ paths: [''] })).statusCode).toBe(400);
    expect((await post({ paths: Array.from({ length: 1001 }, (_, i) => `Films/${i}.mkv`) })).statusCode).toBe(400);
    expect((await get()).state).toBe('idle');
  });

  it('cancel sans lot : { cancelled: false } (POST vide en JSON accepté)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/media/strip-quebec/batch/cancel', headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ cancelled: false });
  });

  it('409 si un lot est déjà en cours ; doublons dédupliqués ; fichier illisible = error', async () => {
    // Faux ffprobe lent (échoue après 1 s) : le lot reste « running » le temps de la requête concurrente, sans ffmpeg.
    const bin = path.join(tmp, 'slowbin');
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, 'ffprobe'), '#!/bin/sh\nsleep 1\nexit 1\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    try {
      const res = await post({ paths: ['Films/junk.mkv', 'Films/junk.mkv'] });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ started: true, total: 1 });
      const again = await post({ paths: ['Films/junk.mkv'] });
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toBeTypeOf('string');
      expect((await app.inject({ method: 'POST', url: '/api/media/strip-quebec/batch/cancel', headers: { 'content-type': 'application/json' } })).json()).toEqual({ cancelled: true });
      expect(await get()).toMatchObject({ state: 'running', cancelRequested: true, current: 'Films/junk.mkv' });
      const end = await finished();
      expect(end).toMatchObject({ state: 'done', total: 1, done: 1, failed: 1 });
      expect(end.items[0]).toMatchObject({ path: 'Films/junk.mkv', status: 'error', error: 'Fichier illisible par ffprobe.' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(!hasFfmpeg)('lot réel : ok / skipped (sans VFQ) / error (illisible) / skipped (trop récent), puis vfq repasse à false partout', async () => {
    const analysis = async () => {
      expect((await app.inject({ method: 'POST', url: '/api/analysis', payload: { dir: '' } })).statusCode).toBe(202);
      const s = await until(async () => (await app.inject({ method: 'GET', url: '/api/analysis' })).json(), (b) => !b.running);
      return Object.fromEntries(s.items.map((i: { path: string }) => [i.path, i]));
    };
    const before = await analysis();
    expect(before['Films/Movie.mkv']).toMatchObject({ vfq: true, vfqTracks: 1 });
    expect(before['Films/Fresh.mkv']).toMatchObject({ vfq: true });
    expect(before['Films/NoVfq.mkv']).toMatchObject({ vfq: false });
    expect(before['Films/junk.mkv']).toMatchObject({ vfq: false, vfqError: expect.any(String) });
    // Ligne d'index déjà vérifiée pour Movie : elle doit suivre la nouvelle taille sans repasser pending.
    cache.db.prepare("INSERT INTO files (path, size, mtime, state) VALUES ('Films/Movie.mkv', 1, 1, 'ok')").run();
    const sizeBefore = (await stat(path.join(batchRoot, 'Films', 'Movie.mkv'))).size;

    const paths = ['Films/Movie.mkv', 'Films/NoVfq.mkv', 'Films/junk.mkv', 'Films/Fresh.mkv'];
    expect((await post({ paths })).json()).toEqual({ started: true, total: 4 });
    const end = await finished();
    expect(end).toMatchObject({ state: 'done', total: 4, done: 4, failed: 1, current: null });
    expect(end.items.map((i: { status: string }) => i.status)).toEqual(['ok', 'skipped', 'error', 'skipped']);
    expect(end.items[0]).toMatchObject({ bytesBefore: sizeBefore, bytesAfter: expect.any(Number) });
    expect(end.bytesSaved).toBe(end.items[0].bytesBefore - end.items[0].bytesAfter);
    expect(end.items[1].error).toMatch(/rien à retirer/);
    expect(end.items[3].error).toMatch(/moins de 10 min/);
    const after = (await stat(path.join(batchRoot, 'Films', 'Movie.mkv')));
    expect(after.size).toBe(end.items[0].bytesAfter);

    // Sans nouveau scan : la ligne d'analyse et l'index sont déjà à jour.
    const rows = Object.fromEntries(((await app.inject({ method: 'GET', url: '/api/analysis' })).json().items as { path: string }[]).map((i) => [i.path, i]));
    expect(rows['Films/Movie.mkv']).toMatchObject({ vfq: false, vfqTracks: 0, vfqError: null, size: after.size });
    expect(rows['Films/Fresh.mkv']).toMatchObject({ vfq: true });
    expect(cache.db.prepare("SELECT size, state FROM files WHERE path = 'Films/Movie.mkv'").get()).toMatchObject({ size: after.size, state: 'ok' });

    // Re-scan : Movie vient du cache de sonde mis à jour (seul le fichier illisible est re-sondé).
    probeSpy.mockClear();
    const again = await analysis();
    expect(again['Films/Movie.mkv']).toMatchObject({ vfq: false });
    expect(probeSpy.mock.calls.map((c) => path.basename(c[0]))).toEqual(['junk.mkv']);
  });

  it.skipIf(!hasFfmpeg)('retrait unitaire (POST /api/media/strip-quebec) : dryRun ne touche pas aux caches, le vrai retrait met l’analyse à jour', async () => {
    const file = path.join(batchRoot, 'Films', 'Fresh.mkv');
    const old = new Date(Date.now() - 3600_000);
    await utimes(file, old, old);
    const dry = await app.inject({ method: 'POST', url: '/api/media/strip-quebec', payload: { path: 'Films/Fresh.mkv', dryRun: true } });
    expect(dry.statusCode).toBe(200);
    expect(((await app.inject({ method: 'GET', url: '/api/analysis' })).json().items as { path: string; vfq: boolean }[]).find((i) => i.path === 'Films/Fresh.mkv')!.vfq).toBe(true);
    const res = await app.inject({ method: 'POST', url: '/api/media/strip-quebec', payload: { path: 'Films/Fresh.mkv' } });
    expect(res.statusCode).toBe(200);
    expect(((await app.inject({ method: 'GET', url: '/api/analysis' })).json().items as { path: string; vfq: boolean }[]).find((i) => i.path === 'Films/Fresh.mkv')!.vfq).toBe(false);
  });
});
