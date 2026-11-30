import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { scanVideos } from '../src/core/library.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';

let tmp: string;
let n = 0;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'mf-cur-'));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

async function tree(files: string[]): Promise<string> {
  const root = path.join(tmp, `t${n++}`);
  for (const f of files) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), '');
  }
  return root;
}

async function pageAll(root: string, limit: number, between?: (page: number) => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | undefined;
  let page = 0;
  do {
    const r = await scanVideos(root, '', { limit, cursor });
    seen.push(...r.files.map((f) => f.path));
    cursor = r.next ?? undefined;
    page++;
    if (cursor && between) await between(page);
  } while (cursor);
  return seen;
}

describe('scan : curseur et noms atypiques', () => {
  const weird = [
    '100%/50% off.mkv',
    '100%/%41.mkv',
    'a b/c d.mkv',
    'a b/ lead.mkv',
    'back\\slash/x\\y.mkv',
    'Été/é.mkv',
    'Eté/é.mkv', // NFD
    'a/x.mkv',
    'A/x.mkv',
    'a/X.mkv',
    'A.mkv',
    'a.mkv',
    'b+c/d&e=f.mkv',
    'q?x/#frag.mkv',
    '日本語/話.mkv',
    'f1.mkv',
    'f01.mkv',
    'f10.mkv',
    'f2.mkv',
  ];

  for (const limit of [1, 2, 3, 7]) {
    it(`pagine sans oubli ni doublon, ordre identique au scan complet (limit=${limit})`, async () => {
      const root = await tree(weird);
      const full = (await scanVideos(root)).files.map((f) => f.path);
      expect(new Set(full).size).toBe(full.length);
      // Les variantes de casse fusionnent sur un FS insensible à la casse (APFS par défaut).
      expect(full.length).toBeGreaterThanOrEqual(weird.length - 3);
      expect(await pageAll(root, limit)).toEqual(full);
    });
  }

  it('le curseur survit à un aller-retour HTTP (%, espaces, \\, unicode, ?, #, &)', async () => {
    const root = await tree(weird);
    const app: FastifyInstance = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }) });
    try {
      const full = (await scanVideos(root)).files.map((f) => f.path);
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const qs = new URLSearchParams({ limit: '1', ...(cursor ? { cursor } : {}) });
        const res = await app.inject({ method: 'GET', url: `/api/library/scan?${qs}` });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        seen.push(...body.files.map((f: { path: string }) => f.path));
        cursor = body.next ?? undefined;
      } while (cursor);
      expect(seen).toEqual(full);
    } finally {
      await app.close();
    }
  });
});

describe('scan : arbre modifié entre deux pages', () => {
  const files = ['a/1.mkv', 'a/2.mkv', 'b/1.mkv', 'b/2.mkv', 'c/1.mkv', 'c/2.mkv'];

  it('dossier du curseur supprimé : reprend au suivant sans doublon', async () => {
    const root = await tree(files);
    const seen = await pageAll(root, 2, async (p) => {
      if (p === 1) await rm(path.join(root, 'a'), { recursive: true });
    });
    expect(seen).toEqual(['a/1.mkv', 'a/2.mkv', 'b/1.mkv', 'b/2.mkv', 'c/1.mkv', 'c/2.mkv']);
  });

  it('dossier du curseur supprimé en milieu de dossier : le reste est servi, pas de plantage', async () => {
    const root = await tree(files);
    const seen = await pageAll(root, 3, async (p) => {
      if (p === 1) await rm(path.join(root, 'b'), { recursive: true });
    });
    expect(seen).toEqual(['a/1.mkv', 'a/2.mkv', 'b/1.mkv', 'c/1.mkv', 'c/2.mkv']);
  });

  it('dossier du curseur renommé après lui : contenu servi une fois', async () => {
    const root = await tree(files);
    const seen = await pageAll(root, 2, async (p) => {
      if (p === 1) await rename(path.join(root, 'a'), path.join(root, 'z'));
    });
    expect(seen).toEqual(['a/1.mkv', 'a/2.mkv', 'b/1.mkv', 'b/2.mkv', 'c/1.mkv', 'c/2.mkv', 'z/1.mkv', 'z/2.mkv']);
  });

  it('fichier curseur supprimé : continue après sa position', async () => {
    const root = await tree(files);
    const first = await scanVideos(root, '', { limit: 3 });
    expect(first.next).toBe('b/1.mkv');
    await rm(path.join(root, 'b', '1.mkv'));
    const rest = await scanVideos(root, '', { cursor: first.next! });
    expect(rest.files.map((f) => f.path)).toEqual(['b/2.mkv', 'c/1.mkv', 'c/2.mkv']);
  });

  it('fichier curseur supprimé et dernier de son dossier : passe au dossier suivant', async () => {
    const root = await tree(files);
    const first = await scanVideos(root, '', { limit: 2 });
    expect(first.next).toBe('a/2.mkv');
    await rm(path.join(root, 'a', '2.mkv'));
    const rest = await scanVideos(root, '', { cursor: first.next! });
    expect(rest.files.map((f) => f.path)).toEqual(['b/1.mkv', 'b/2.mkv', 'c/1.mkv', 'c/2.mkv']);
  });

  it('curseur vers un chemin entièrement disparu : pas de plantage, reprise par ordre de tri', async () => {
    const root = await tree(files);
    const rest = await scanVideos(root, '', { cursor: 'ghost/deep/x.mkv' });
    expect(rest.files).toEqual([]);
    const mid = await scanVideos(root, '', { cursor: 'b/ghost/x.mkv' });
    expect(mid.files.map((f) => f.path)).toEqual(['c/1.mkv', 'c/2.mkv']);
  });

  it('curseur fichier devenu dossier (même nom) : pas de plantage', async () => {
    const root = await tree(['a/1.mkv', 'z.mkv']);
    await rm(path.join(root, 'a', '1.mkv'));
    await mkdir(path.join(root, 'a', '1.mkv'));
    await writeFile(path.join(root, 'a', '1.mkv', 'in.mkv'), '');
    const rest = await scanVideos(root, '', { cursor: 'a/1.mkv' });
    expect(rest.files.map((f) => f.path)).toContain('z.mkv');
  });
});

describe('dossier illisible', () => {
  it('onError ignore le dossier et continue ; sans onError, l’erreur remonte', async () => {
    const root = await tree(['a/1.mkv', 'b/2.mkv']);
    await chmod(path.join(root, 'a'), 0o000);
    try {
      const errors: string[] = [];
      const r = await scanVideos(root, '', { onError: (rel) => errors.push(rel) });
      expect(r.files.map((f) => f.path)).toEqual(['b/2.mkv']);
      expect(errors).toEqual(['a']);
      if (process.getuid?.() !== 0) await expect(scanVideos(root)).rejects.toThrow();
    } finally {
      await chmod(path.join(root, 'a'), 0o755);
    }
  });
});
