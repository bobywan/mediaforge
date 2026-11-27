import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MetadataProvider } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { AnalysisJob } from '../src/server/analysisJob.js';
import { ProbeCache } from '../src/server/probeCache.js';

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'analysis-'));
  await mkdir(path.join(root, 'Series', 'S1'), { recursive: true });
  await writeFile(path.join(root, 'Series', 'A.S01E01.mkv'), 'abc');
  await writeFile(path.join(root, 'Series', 'S1', 'A.S01E02.mkv'), 'abcd');
  await writeFile(path.join(root, 'Series', 'notes.txt'), 'x');
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** `gate` bloque chaque recherche tant qu'elle n'est pas résolue ; « Boom » échoue toujours. */
function setup(gate?: Promise<void>) {
  const searched: string[] = [];
  const provider: MetadataProvider = {
    id: 'tvmaze',
    label: 'tvmaze',
    isConfigured: () => true,
    supports: () => true,
    search: async (q) => {
      searched.push(q.title);
      await gate;
      if (q.title === 'Boom') throw new Error('boom');
      return [{ provider: 'tvmaze', id: '1', title: q.title, type: 'series' }];
    },
    getEpisode: async (_sid, season, episode) => ({ season, episode, title: `Titre ${episode}` }),
  };
  const job = new AnalysisJob(new ProviderRegistry([provider]), { mediaRoot: root, maxScanDepth: 5, stripOtherLanguages: true }, { warn: () => {} }, new ProbeCache());
  return { job, searched };
}

const names = (n: number) => Array.from({ length: n }, (_, i) => `Show.S01E${String(i + 1).padStart(2, '0')}.mkv`);
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('AnalysisJob', () => {
  it('traite tous les chemins et pagine avec `after`', async () => {
    const { job } = setup();
    expect(job.snapshot(0)).toMatchObject({ running: false, total: 0, done: 0, items: [], nextSeq: 0 });
    expect(job.start({ paths: names(3) })).toBe(true);
    await job.idle();
    const all = job.snapshot(0);
    expect(all).toMatchObject({ running: false, stopped: false, scanning: false, total: 3, done: 3, error: null, nextSeq: 3 });
    expect(all.items.map((i) => i.seq)).toEqual([1, 2, 3]);
    expect(all.items[0]).toMatchObject({ path: 'Show.S01E01.mkv', provider: 'tvmaze', error: null, mtimeMs: null, size: null });
    expect(all.items[0]!.matches[0]).toMatchObject({ id: '1' });
    expect(all.items[0]!.episodes).toEqual([{ season: 1, episode: 1, title: 'Titre 1' }]);
    const rest = job.snapshot(2);
    expect(rest.items.map((i) => i.seq)).toEqual([3]);
    expect(rest.nextSeq).toBe(3);
    expect(job.snapshot(3).items).toEqual([]);
  });

  it('plafonne une réponse à 5000 lignes', async () => {
    const { job } = setup();
    job.start({ paths: names(5001).map((n, i) => `d${i}/${n}`) });
    await job.idle();
    const page = job.snapshot(0);
    expect(page.items).toHaveLength(5000);
    expect(page.nextSeq).toBe(5000);
    expect(job.snapshot(page.nextSeq).items.map((i) => i.seq)).toEqual([5001]);
  });

  it("une erreur sur un fichier n'arrête pas le job", async () => {
    const { job } = setup();
    job.start({ paths: ['A.S01E01.mkv', 'Boom.S01E01.mkv', 'C.S01E01.mkv'], provider: 'tvmaze' });
    await job.idle();
    const { items, done } = job.snapshot(0);
    expect(done).toBe(3);
    expect(items.map((i) => i.error !== null)).toEqual([false, true, false]);
    expect(items[1]).toMatchObject({ matches: [], provider: null });
  });

  it('expose le fichier en cours et les horodatages (preuve de vie)', async () => {
    let open!: () => void;
    const { job } = setup(new Promise<void>((r) => (open = r)));
    expect(job.snapshot(0)).toMatchObject({ current: null, startedAt: null, updatedAt: null, finishedAt: null });
    job.start({ paths: ['T0/Show.S01E01.mkv', 'T1/Show.S01E02.mkv'] });
    await tick();
    const mid = job.snapshot(0);
    expect(mid.current).toBe('T0/Show.S01E01.mkv');
    expect(mid.startedAt).toBeTypeOf('number');
    expect(mid.updatedAt).toBeGreaterThanOrEqual(mid.startedAt!);
    expect(mid.finishedAt).toBeNull();
    open();
    await job.idle();
    const end = job.snapshot(0);
    expect(end.current).toBeNull();
    expect(end.finishedAt).toBeGreaterThanOrEqual(end.startedAt!);
  });

  it('job bloqué : updatedAt ne bouge pas (base du « semble bloquée » de l’UI)', async () => {
    let open!: () => void;
    const { job } = setup(new Promise<void>((r) => (open = r)));
    job.start({ paths: names(2) });
    await tick();
    const a = job.snapshot(0);
    await new Promise((r) => setTimeout(r, 30));
    const b = job.snapshot(0);
    expect(b.updatedAt).toBe(a.updatedAt);
    expect(b.current).toBe('Show.S01E01.mkv');
    open();
    await job.idle();
    expect(job.snapshot(0).updatedAt).toBeGreaterThan(a.updatedAt!);
  });

  it('stop : current vidé, finishedAt renseigné', async () => {
    let open!: () => void;
    const { job } = setup(new Promise<void>((r) => (open = r)));
    job.start({ paths: names(3) });
    await tick();
    job.stop();
    open();
    await job.idle();
    const s = job.snapshot(0);
    expect(s.current).toBeNull();
    expect(s.finishedAt).toBeGreaterThanOrEqual(s.startedAt!);
    expect(s.updatedAt).toBe(s.finishedAt);
  });

  it('erreur du job : current vidé, finishedAt renseigné', async () => {
    const { job } = setup();
    job.start({ dir: 'nope' });
    await job.idle();
    const s = job.snapshot(0);
    expect(s.error).toBeTypeOf('string');
    expect(s).toMatchObject({ current: null, startedAt: expect.any(Number), finishedAt: expect.any(Number) });
  });

  it('un nouveau job remet finishedAt à null', async () => {
    const { job } = setup();
    job.start({ paths: names(1) });
    await job.idle();
    expect(job.snapshot(0).finishedAt).toBeTypeOf('number');
    job.start({ paths: names(1) });
    expect(job.snapshot(0)).toMatchObject({ running: true, finishedAt: null });
    await job.idle();
    expect(job.snapshot(0).current).toBeNull();
  });

  it('stop : finit le fichier en cours puis s’arrête', async () => {
    let open!: () => void;
    const { job, searched } = setup(new Promise<void>((r) => (open = r)));
    job.start({ paths: names(3).map((n, i) => `T${i}/${n}`) });
    await tick();
    expect(job.stop()).toBe(true);
    open();
    await job.idle();
    expect(job.snapshot(0)).toMatchObject({ running: false, stopped: true, total: 3, done: 1 });
    expect(searched).toHaveLength(1);
    expect(job.stop()).toBe(false);
  });

  it('un second start pendant un job renvoie false, puis true une fois fini', async () => {
    let open!: () => void;
    const { job } = setup(new Promise<void>((r) => (open = r)));
    expect(job.start({ paths: names(1) })).toBe(true);
    expect(job.start({ paths: names(2) })).toBe(false);
    open();
    await job.idle();
    expect(job.start({ paths: names(2) })).toBe(true);
    await job.idle();
    expect(job.snapshot(0)).toMatchObject({ total: 2, done: 2 }); // les résultats précédents sont remplacés
  });

  it('dir : scanne récursivement les vidéos et renseigne taille et date', async () => {
    const { job } = setup();
    job.start({ dir: 'Series' });
    await job.idle();
    const { items, total, scanning } = job.snapshot(0);
    expect(scanning).toBe(false);
    expect(total).toBe(2);
    expect(items.map((i) => i.path).sort()).toEqual(['Series/A.S01E01.mkv', 'Series/S1/A.S01E02.mkv']);
    expect(items.find((i) => i.path === 'Series/A.S01E01.mkv')).toMatchObject({ size: 3, mtimeMs: expect.any(Number) });
  });

  it('dir introuvable : erreur du job, sans ligne', async () => {
    const { job } = setup();
    job.start({ dir: 'nope' });
    await job.idle();
    expect(job.snapshot(0)).toMatchObject({ running: false, total: 0, items: [], error: expect.any(String) });
  });

  it("dir = un fichier : l'erreur du job ne contient pas de chemin absolu", async () => {
    const { job } = setup();
    job.start({ dir: 'Series/A.S01E01.mkv' });
    await job.idle();
    const { error } = job.snapshot(0);
    expect(error).toBeTruthy();
    expect(error).not.toContain(root);
  });

  it('shutdown : attend la fin et refuse un nouveau job', async () => {
    const { job } = setup();
    job.start({ paths: names(2) });
    await job.shutdown();
    expect(job.snapshot(0).running).toBe(false);
    expect(job.start({ paths: names(1) })).toBe(false);
  });
});
