import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ApiCache } from '../src/api/cache.js';
import type { MediaMatch, MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { DETECTION_VERSION, MediaToolError, missingToolError } from '../src/core/media/probe.js';
import { buildApp } from '../src/server/app.js';
import { PROBE_MAX_AGE_MS, refreshProbe } from '../src/server/cleanIndex.js';
import { Indexer } from '../src/server/indexer.js';
import { LibraryIndex } from '../src/server/libraryIndex.js';
import { ProbeCache } from '../src/server/probeCache.js';
import { StripBatchJob } from '../src/server/stripBatch.js';
import { ENCANTO_AUDIOS, ENCANTO_SUBS, makeMultiMkv } from './mkv.js';

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((b) => spawnSync(b, ['-version']).status === 0);
const log = { warn: () => {}, error: () => {} };

let tmp: string;
let n = 0;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'mf-clean-'));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

async function tree(files: string[]): Promise<string> {
  const root = path.join(tmp, `t${n++}`);
  await mkdir(root, { recursive: true });
  for (const f of files) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), 'x');
  }
  return root;
}

/** Fournisseur qui reconnaît tout comme un film, avec une VO anglaise. */
const registry = () =>
  new ProviderRegistry(
    (['tmdb', 'tvmaze', 'anidb', 'omdb'] as const).map(
      (id): MetadataProvider => ({
        id: id as ProviderId,
        label: id,
        isConfigured: () => id === 'tmdb',
        supports: () => true,
        search: async (q): Promise<MediaMatch[]> => [{ provider: id, id: 'm', title: q.title, type: 'movie', ...(q.year ? { year: q.year } : {}), originalLanguage: 'en' }],
      }),
    ),
  );

/** ffprobe simulé : nombre de pistes par chemin, appels et VO enregistrés. */
class FakeProbes extends ProbeCache {
  calls: string[] = [];
  vos: Record<string, string | null> = {};
  counts: Record<string, number> = {};
  failing = new Set<string>();
  unavailable = false;
  override async vfqTracks(rel: string, _abs: string, _size: number, _mtime: number, vo: string | null = null, force = false): Promise<number> {
    this.calls.push(force ? `${rel}!` : rel);
    this.vos[rel] = vo;
    if (this.unavailable) throw missingToolError('ffprobe');
    if (this.failing.has(rel)) throw new MediaToolError('Fichier illisible par ffprobe.', 422);
    return this.counts[rel] ?? 0;
  }
}

const cfg = (root: string, env: Record<string, string> = {}) => loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0', ...env });

async function setup(files: string[], env: Record<string, string> = {}) {
  const root = await tree(files);
  const db = new DatabaseSync(':memory:');
  const index = new LibraryIndex(db);
  const probes = new FakeProbes();
  const indexer = new Indexer(index, registry(), cfg(root, env), log, probes);
  const run = async () => {
    expect(indexer.start()).toBe(true);
    await indexer.idle();
  };
  return { root, db, index, probes, indexer, run };
}

describe('scan : sonde des pistes à retirer dans l’index', () => {
  it('le scan remplit tracks_to_remove / probed_at ; un re-scan ne re-sonde que le fichier modifié', async () => {
    const t = await setup(['Films/A (2001).mkv', 'Films/B (2002).mkv', 'Films/C (2003).mkv']);
    t.probes.counts = { 'Films/A (2001).mkv': 2, 'Films/C (2003).mkv': 1 };
    await t.run();
    expect(t.probes.calls.sort()).toEqual(['Films/A (2001).mkv', 'Films/B (2002).mkv', 'Films/C (2003).mkv']);
    expect(t.index.listClean(undefined, 10)).toEqual({
      items: [
        { path: 'Films/A (2001).mkv', size: 1, mtime: expect.any(Number), tracks: 2, probedAt: expect.any(Number) },
        { path: 'Films/C (2003).mkv', size: 1, mtime: expect.any(Number), tracks: 1, probedAt: expect.any(Number) },
      ],
      next: null,
    });
    expect(t.index.cleanCounts()).toEqual({ files: 2, tracks: 3, bytes: 2, unprobed: 0 });
    expect(t.indexer.progress).toMatchObject({ phase: null, toProbe: 3, probed: 3 });

    t.probes.calls = [];
    await t.run();
    expect(t.probes.calls).toEqual([]); // rien n'a changé : ni fournisseur, ni ffprobe

    await writeFile(path.join(t.root, 'Films/A (2001).mkv'), 'plus gros');
    t.probes.counts['Films/A (2001).mkv'] = 0;
    await t.run();
    expect(t.probes.calls).toEqual(['Films/A (2001).mkv']);
    expect(t.index.cleanCounts()).toMatchObject({ files: 1, tracks: 1 });
  });

  it('une date de modification seule modifiée (même taille) re-sonde ce fichier et pas les autres', async () => {
    const t = await setup(['Films/A (2001).mkv', 'Films/B (2002).mkv']);
    await t.run();
    t.probes.calls = [];
    const later = new Date(Date.now() + 60_000);
    await utimes(path.join(t.root, 'Films/A (2001).mkv'), later, later);
    await t.run();
    expect(t.probes.calls).toEqual(['Films/A (2001).mkv']);
  });

  it('un changement de format (re-vérification) garde la sonde d’un fichier inchangé', async () => {
    const t = await setup(['Films/A (2001).mkv']);
    t.probes.counts = { 'Films/A (2001).mkv': 2 };
    await t.run();
    t.probes.calls = [];
    const other = new Indexer(t.index, registry(), cfg(t.root, { MOVIE_FORMAT: 'Cinema/{title}' }), log, t.probes);
    other.start();
    await other.idle();
    expect(t.index.counts().ok).toBe(0); // bien re-vérifié (A (2001).mkv devient A.mkv)
    expect(t.probes.calls).toEqual([]);
    expect(t.index.cleanCounts().files).toBe(1);
  });

  it('la VO du meilleur résultat est transmise à la sonde (STRIP_OTHER_LANGUAGES), absente sinon', async () => {
    const on = await setup(['Films/A (2001).mkv']);
    await on.run();
    expect(on.probes.vos['Films/A (2001).mkv']).toBe('en');
    const off = await setup(['Films/A (2001).mkv'], { STRIP_OTHER_LANGUAGES: 'false' });
    await off.run();
    expect(off.probes.vos['Films/A (2001).mkv']).toBeNull();
  });

  it('ffprobe absent : le scan finit, lastError le dit, rien n’est marqué sondé', async () => {
    const t = await setup(['Films/A (2001).mkv', 'Films/B (2002).mkv']);
    t.probes.unavailable = true;
    await t.run();
    expect(t.indexer.lastError).toMatch(/ffprobe/);
    expect(t.index.counts().ok).toBe(2);
    expect(t.index.cleanCounts()).toMatchObject({ files: 0, unprobed: 2 });
    t.probes.unavailable = false;
    await t.run(); // ffprobe installé depuis : les fichiers inchangés sont sondés sans re-vérification
    expect(t.index.cleanCounts().unprobed).toBe(0);
  });

  it('sonde en échec : notée sans résultat, pas retentée tant que le fichier ne change pas, les autres continuent', async () => {
    const t = await setup(['Films/A (2001).mkv', 'Films/B (2002).mkv']);
    t.probes.failing.add('Films/A (2001).mkv');
    t.probes.counts = { 'Films/B (2002).mkv': 1 };
    await t.run();
    expect(t.index.cleanCounts()).toMatchObject({ files: 1, unprobed: 0 });
    t.probes.calls = [];
    await t.run();
    expect(t.probes.calls).toEqual([]);
  });

  it('une version de détection plus ancienne est re-sondée', async () => {
    const t = await setup(['Films/A (2001).mkv']);
    await t.run();
    t.db.prepare('UPDATE files SET probe_detection = ?').run(DETECTION_VERSION - 1);
    t.probes.calls = [];
    await t.run();
    expect(t.probes.calls).toEqual(['Films/A (2001).mkv']);
  });

  it('listClean : pages triées avec curseur', async () => {
    const t = await setup(['Films/A (2001).mkv', 'Films/B (2002).mkv', 'Films/C (2003).mkv']);
    t.probes.counts = { 'Films/A (2001).mkv': 1, 'Films/B (2002).mkv': 1, 'Films/C (2003).mkv': 1 };
    await t.run();
    const p1 = t.index.listClean(undefined, 2);
    expect(p1.items.map((i) => i.path)).toEqual(['Films/A (2001).mkv', 'Films/B (2002).mkv']);
    expect(p1.next).toBe('Films/B (2002).mkv');
    expect(t.index.listClean(p1.next!, 2)).toMatchObject({ items: [{ path: 'Films/C (2003).mkv' }], next: null });
    expect(t.index.listClean(undefined, 3)).toMatchObject({ next: null }); // page exactement pleine : pas de page vide en plus
  });
});

describe('migration de la table files', () => {
  it('base d’avant (sans colonnes de sonde) : colonnes ajoutées, lignes conservées, idempotent', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, state TEXT NOT NULL,
      destination TEXT, match_json TEXT, message TEXT, fmt_hash TEXT, checked_at INTEGER)`);
    db.prepare("INSERT INTO files (path, size, mtime, state) VALUES ('a/A.mkv', 5, 6, 'ok')").run();
    const index = new LibraryIndex(db);
    expect(index.unprobed(10)).toEqual([{ path: 'a/A.mkv', originalLanguage: null }]);
    expect(index.counts().ok).toBe(1);
    expect(() => new LibraryIndex(db)).not.toThrow();
    expect(index.listErrors()).toEqual([]);
  });
});

describe('refreshProbe : fraîcheur avant un retrait', () => {
  async function indexed(tracks = 2) {
    const t = await setup(['Films/A (2001).mkv']);
    t.probes.counts = { 'Films/A (2001).mkv': tracks };
    await t.run();
    t.probes.calls = [];
    const refresh = (now?: number, rel = 'Films/A (2001).mkv') => refreshProbe(t.index, t.probes, t.root, rel, async () => 'en', now);
    return { ...t, refresh };
  }

  it('index à jour (même taille et date, sonde récente) : rien à faire, pas de ffprobe', async () => {
    const t = await indexed();
    expect(await t.refresh()).toBeUndefined();
    expect(t.probes.calls).toEqual([]);
  });

  it('fichier absent de l’index : ignoré', async () => {
    const t = await indexed();
    expect(await t.refresh(undefined, 'Films/Inconnu.mkv')).toBeUndefined();
  });

  it('fichier modifié depuis le scan : re-sondé seul, index mis à jour, message', async () => {
    const t = await indexed(2);
    await writeFile(path.join(t.root, 'Films/A (2001).mkv'), 'autre contenu');
    t.probes.counts['Films/A (2001).mkv'] = 0;
    expect(await t.refresh()).toMatch(/modifié depuis le scan.*0 piste/);
    expect(t.probes.calls).toEqual(['Films/A (2001).mkv!']);
    expect(t.index.cleanCounts().files).toBe(0);
  });

  it('sonde de plus de 7 jours : re-sondée même si le fichier est inchangé', async () => {
    const t = await indexed(1);
    expect(await t.refresh(Date.now() + PROBE_MAX_AGE_MS - 60_000)).toBeUndefined();
    expect(await t.refresh(Date.now() + PROBE_MAX_AGE_MS + 60_000)).toMatch(/Sonde de plus de 7 jours/);
    expect(t.probes.calls).toEqual(['Films/A (2001).mkv!']);
  });

  it('re-sonde impossible (ffprobe absent, fichier disparu) : message, jamais d’exception', async () => {
    const t = await indexed();
    await writeFile(path.join(t.root, 'Films/A (2001).mkv'), 'autre contenu');
    t.probes.unavailable = true;
    expect(await t.refresh()).toMatch(/Re-sonde impossible : .*ffprobe/);
    await rm(path.join(t.root, 'Films/A (2001).mkv'));
    expect(await t.refresh()).toMatch(/Re-sonde impossible/);
  });
});

describe('StripBatchJob : erreurs persistées, jamais d’arrêt', () => {
  const result = { dryRun: false, removed: [], kept: [], bytesBefore: 10, bytesAfter: 4 } as never;

  it('continue après une erreur, mémorise les erreurs, le lot suivant les remplace', async () => {
    const index = new LibraryIndex(new DatabaseSync(':memory:'));
    const fail = new Set(['b.mkv', 'c.mkv']);
    const job = new StripBatchJob(
      async (rel) => {
        if (fail.has(rel)) throw new MediaToolError(`Remux en échec : ${rel}`, 500);
        return result;
      },
      log,
      { errors: index, prepare: async (rel) => (rel === 'a.mkv' ? 'Fichier modifié : re-sondé.' : undefined) },
    );
    expect(job.start(['a.mkv', 'b.mkv', 'c.mkv', 'd.mkv'])).toBe(true);
    await job.idle();
    const snap = job.snapshot();
    expect(snap.items.map((i) => i.status)).toEqual(['ok', 'error', 'error', 'ok']);
    expect(snap.items[0]).toMatchObject({ note: 'Fichier modifié : re-sondé.' });
    expect(index.listErrors('strip').map((e) => [e.path, e.message])).toEqual([
      ['b.mkv', 'Remux en échec : b.mkv'],
      ['c.mkv', 'Remux en échec : c.mkv'],
    ]);
    expect(index.errorCounts()).toEqual({ strip: 2, rename: 0 });

    fail.delete('b.mkv'); // « réessayer » : on renvoie les chemins en échec
    job.start(index.listErrors('strip').map((e) => e.path));
    await job.idle();
    expect(index.listErrors('strip').map((e) => e.path)).toEqual(['c.mkv']);
  });

  it('erreur non typée (message brut avec chemin absolu) : message générique mémorisé, le lot continue', async () => {
    const index = new LibraryIndex(new DatabaseSync(':memory:'));
    const job = new StripBatchJob(
      async (rel) => {
        if (rel === 'a.mkv') throw new Error("ENOSPC: no space left, open '/srv/secret/media/a.mkv'");
        return result;
      },
      log,
      { errors: index },
    );
    job.start(['a.mkv', 'b.mkv']);
    await job.idle();
    expect(job.snapshot().items.map((i) => i.status)).toEqual(['error', 'ok']);
    const [err] = index.listErrors('strip');
    expect(err!.message).toBe('Échec du retrait.');
    expect(err!.message).not.toContain('/srv');
  });

  it('une base qui refuse d’enregistrer n’arrête pas le lot', async () => {
    const broken = { replaceErrors: () => { throw new Error('disque plein'); }, addError: () => { throw new Error('disque plein'); } };
    const job = new StripBatchJob(async (rel) => { if (rel === 'a.mkv') throw new Error('boom'); return result; }, log, { errors: broken });
    job.start(['a.mkv', 'b.mkv']);
    await job.idle();
    expect(job.snapshot()).toMatchObject({ state: 'done', failed: 1 });
  });

  it('les erreurs survivent à un redémarrage (même base, nouvel objet)', () => {
    const db = new DatabaseSync(':memory:');
    new LibraryIndex(db).addError('rename', 'a/A.mkv', 'La destination existe déjà.');
    expect(new LibraryIndex(db).listErrors()).toEqual([{ kind: 'rename', path: 'a/A.mkv', message: 'La destination existe déjà.', at: expect.any(Number) }]);
  });
});

describe('routes /api/index/clean, /errors et lot depuis l’index', () => {
  let app: FastifyInstance;
  afterEach(() => app?.close());

  async function appWith(files: string[], env: Record<string, string> = {}) {
    const root = await tree(files);
    const cache = new ApiCache(':memory:');
    app = await buildApp({ config: cfg(root, env), registry: registry(), cache });
    const scan = async () => {
      await app.inject({ method: 'POST', url: '/api/index/scan' });
      for (let i = 0; i < 400 && (await app.inject({ url: '/api/index/status' })).json().running; i++) await new Promise((r) => setTimeout(r, 5));
    };
    const waitBatch = async () => {
      for (let i = 0; i < 400 && (await app.inject({ url: '/api/media/strip-quebec/batch' })).json().state === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
      return (await app.inject({ url: '/api/media/strip-quebec/batch' })).json();
    };
    return { root, cache, scan, waitBatch };
  }

  it('GET /api/index/clean : page + compteurs ; status porte clean et errors', async () => {
    const t = await appWith(['Films/A (2001).mkv', 'Films/B (2002).mkv', 'Films/C (2003).mkv']);
    await t.scan(); // fichiers factices : ffprobe les juge illisibles, rien à nettoyer
    expect((await app.inject({ url: '/api/index/clean' })).json()).toEqual({ items: [], next: null, counts: { files: 0, tracks: 0, bytes: 0, unprobed: 0 } });
    t.cache.db.prepare("UPDATE files SET tracks_to_remove = 2, probed_at = 5 WHERE path != 'Films/B (2002).mkv'").run();
    const page = (await app.inject({ url: '/api/index/clean?limit=1' })).json();
    expect(page).toMatchObject({ items: [{ path: 'Films/A (2001).mkv', tracks: 2, probedAt: 5 }], next: 'Films/A (2001).mkv', counts: { files: 2, tracks: 4 } });
    expect((await app.inject({ url: `/api/index/clean?limit=1&cursor=${encodeURIComponent(page.next)}` })).json().items.map((i: { path: string }) => i.path)).toEqual(['Films/C (2003).mkv']);
    expect((await app.inject({ url: '/api/index/status' })).json()).toMatchObject({ clean: { files: 2, tracks: 4 }, errors: { strip: 0, rename: 0 } });
    for (const q of ['limit=0', 'limit=1001', 'cursor=']) expect((await app.inject({ url: `/api/index/clean?${q}` })).statusCode, q).toBe(400);
  });

  it('lot depuis l’index : continue malgré les erreurs (dont un fichier disparu), erreurs listables, réessayables, écartables', async () => {
    const t = await appWith(['Films/A (2001).mkv', 'Films/B (2002).mkv', 'Films/C (2003).mkv']);
    await t.scan();
    t.cache.db.prepare('UPDATE files SET tracks_to_remove = 1, probed_at = ?').run(Date.now());
    await rm(path.join(t.root, 'Films/B (2002).mkv'));

    const res = await app.inject({ method: 'POST', url: '/api/media/strip-quebec/batch', payload: { fromIndex: true } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ started: true, total: 3 });
    const snap = await t.waitBatch();
    expect(snap).toMatchObject({ state: 'done', total: 3, done: 3, failed: 3 });
    expect(snap.items.map((i: { path: string }) => i.path)).toEqual(['Films/A (2001).mkv', 'Films/B (2002).mkv', 'Films/C (2003).mkv']);
    for (const i of snap.items) expect(i.error).not.toContain(t.root);

    const errors = (await app.inject({ url: '/api/index/errors?kind=strip' })).json();
    expect(errors.paths).toEqual(['Films/A (2001).mkv', 'Films/B (2002).mkv', 'Films/C (2003).mkv']);
    expect(errors.items[0]).toMatchObject({ kind: 'strip', path: 'Films/A (2001).mkv', message: expect.any(String), at: expect.any(Number) });
    expect((await app.inject({ url: '/api/index/errors?kind=rename' })).json()).toEqual({ items: [], paths: [] });
    expect((await app.inject({ url: '/api/index/status' })).json().errors).toEqual({ strip: 3, rename: 0 });

    // « Réessayer » : les chemins renvoyés repartent tels quels vers la route de lot existante.
    const retry = await app.inject({ method: 'POST', url: '/api/media/strip-quebec/batch', payload: { paths: ['Films/A (2001).mkv'] } });
    expect(retry.statusCode).toBe(202);
    await t.waitBatch();
    expect((await app.inject({ url: '/api/index/errors' })).json().paths).toEqual(['Films/A (2001).mkv']);

    expect((await app.inject({ method: 'POST', url: '/api/index/errors/dismiss?kind=rename' })).json()).toEqual({ dismissed: 0 });
    expect((await app.inject({ method: 'POST', url: '/api/index/errors/dismiss' })).json()).toEqual({ dismissed: 1 });
    expect((await app.inject({ url: '/api/index/errors' })).json()).toEqual({ items: [], paths: [] });
  });

  it('clean et lot fromIndex : `prefix` limite au dossier', async () => {
    const t = await appWith(['Series/A/1 (2001).mkv', 'Series/A 2/2 (2002).mkv', 'Films/3 (2003).mkv']);
    await t.scan();
    t.cache.db.prepare('UPDATE files SET tracks_to_remove = 1, probed_at = ?').run(Date.now());
    const paths = async (q: string) => (await app.inject({ url: `/api/index/clean?${q}` })).json().items.map((i: { path: string }) => i.path);
    expect(await paths('prefix=Series%2FA')).toEqual(['Series/A/1 (2001).mkv']);
    expect(await paths('prefix=Films%2F3%20(2003).mkv')).toEqual(['Films/3 (2003).mkv']);
    expect(await paths('')).toHaveLength(3);
    const counts = async (q: string) => (await app.inject({ url: `/api/index/clean?${q}` })).json().counts;
    expect(await counts('prefix=Series%2FA')).toMatchObject({ files: 1, tracks: 1 }); // `Series/A 2` n'est pas sous `Series/A`
    expect(await counts('prefix=Series')).toMatchObject({ files: 2, tracks: 2 });
    expect(await counts('')).toMatchObject({ files: 3, tracks: 3 });
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/media/strip-quebec/batch', payload });
    expect((await post({ fromIndex: true, prefix: '../x' })).statusCode).toBe(400);
    expect((await post({ fromIndex: true, prefix: 'Series/A' })).json()).toEqual({ started: true, total: 1 });
    expect((await t.waitBatch()).items.map((i: { path: string }) => i.path)).toEqual(['Series/A/1 (2001).mkv']);
  });

  it('lot : paths XOR fromIndex, rien à nettoyer = started false, 503 sans index', async () => {
    const t = await appWith(['Films/A (2001).mkv']);
    await t.scan();
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/media/strip-quebec/batch', payload });
    expect((await post({})).statusCode).toBe(400);
    expect((await post({ paths: ['Films/A (2001).mkv'], fromIndex: true })).statusCode).toBe(400);
    expect((await post({ fromIndex: false })).statusCode).toBe(400);
    expect((await post({ paths: [] })).statusCode).toBe(400);
    expect((await post({ fromIndex: true })).json()).toEqual({ started: false, total: 0 });
    await app.close();
    app = await buildApp({ config: cfg(await tree([])) });
    expect((await post({ fromIndex: true })).statusCode).toBe(503);
    expect((await app.inject({ url: '/api/index/clean' })).statusCode).toBe(503);
    expect((await app.inject({ url: '/api/index/errors' })).statusCode).toBe(503);
    expect((await app.inject({ method: 'POST', url: '/api/index/errors/dismiss' })).statusCode).toBe(503);
  });

  it('/api/rename/apply : erreurs du lot mémorisées (source absente, doublon de destination), le suivant les remplace', async () => {
    const t = await appWith(['v/a.mkv', 'v/b.mkv', 'v/c.mkv']);
    const apply = (operations: { from: string; to: string }[]) => app.inject({ method: 'POST', url: '/api/rename/apply', payload: { operations } });
    const res = await apply([
      { from: 'v/absent.mkv', to: 'X/absent.mkv' },
      { from: 'v/a.mkv', to: 'X/Meme.mkv' },
      { from: 'v/b.mkv', to: 'x/meme.mkv' },
      { from: 'v/c.mkv', to: 'X/c.mkv' },
    ]);
    expect(res.json().results.map((r: { status: string }) => r.status)).toEqual(['error', 'error', 'error', 'renamed']);
    expect((await app.inject({ url: '/api/index/errors?kind=rename' })).json().paths).toEqual(['v/a.mkv', 'v/absent.mkv', 'v/b.mkv']);
    await apply([{ from: 'v/a.mkv', to: 'X/a.mkv' }]);
    expect((await app.inject({ url: '/api/index/errors' })).json()).toEqual({ items: [], paths: [] });
    void t;
  });
});

describe.skipIf(!hasFfmpeg)('ffprobe réel : scan, nettoyage depuis l’index, re-sonde avant retrait', () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  it('un fichier modifié après le scan est re-sondé puis nettoyé ; l’index passe à 0 piste', async () => {
    const root = path.join(tmp, `real${n++}`);
    const file = path.join(root, 'Films/Encanto (2021).mkv');
    await makeMultiMkv(file, ENCANTO_AUDIOS, ENCANTO_SUBS);
    const old = new Date(Date.now() - 3600_000);
    await utimes(file, old, old);
    app = await buildApp({ config: cfg(root), registry: registry(), cache: new ApiCache(':memory:') });
    await app.inject({ method: 'POST', url: '/api/index/scan' });
    for (let i = 0; i < 400 && (await app.inject({ url: '/api/index/status' })).json().running; i++) await new Promise((r) => setTimeout(r, 10));
    const clean = (await app.inject({ url: '/api/index/clean' })).json();
    expect(clean.items).toHaveLength(1);
    expect(clean.items[0].tracks).toBeGreaterThan(0);

    // Le fichier change sous le serveur (même contenu, autre date) : l'index est périmé.
    const newer = new Date(Date.now() - 1800_000);
    await utimes(file, newer, newer);
    expect((await app.inject({ method: 'POST', url: '/api/media/strip-quebec/batch', payload: { fromIndex: true } })).statusCode).toBe(202);
    let snap = (await app.inject({ url: '/api/media/strip-quebec/batch' })).json();
    for (let i = 0; i < 600 && snap.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      snap = (await app.inject({ url: '/api/media/strip-quebec/batch' })).json();
    }
    expect(snap.items[0]).toMatchObject({ status: 'ok', note: expect.stringMatching(/modifié depuis le scan/) });
    expect((await app.inject({ url: '/api/index/clean' })).json()).toMatchObject({ items: [], counts: { files: 0 } });
    expect((await app.inject({ url: '/api/index/status' })).json().errors).toEqual({ strip: 0, rename: 0 });
  });
});
