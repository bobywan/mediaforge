import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LibraryPathError, listDirectory, scanVideos } from '../src/core/library.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';
import type { FastifyInstance } from 'fastify';

let tmp: string;
let root: string;
let outside: string;
let app: FastifyInstance;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'mf-lib-'));
  root = path.join(tmp, 'media');
  outside = path.join(tmp, 'secret');
  await mkdir(path.join(root, 'Series', 'Show', 'S01'), { recursive: true });
  await mkdir(path.join(root, 'Films'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(outside, 'leak.mkv'), 'x');
  await writeFile(path.join(root, 'Films', 'Heat.1995.mkv'), 'abc');
  await writeFile(path.join(root, 'Films', 'notes.txt'), 'x');
  await writeFile(path.join(root, 'Films', '.hidden.mkv'), 'x');
  await writeFile(path.join(root, 'Series', 'Show', 'S01', 'Show.S01E02.mkv'), 'x');
  await writeFile(path.join(root, 'Series', 'Show', 'S01', 'Show.S01E10.mkv'), 'x');
  await writeFile(path.join(root, 'Series', 'Show', 'S01', 'Show.S01E01.mkv'), 'x');
  await symlink(outside, path.join(root, 'evasion'));
  app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }) });
});
afterAll(async () => {
  await app.close();
  await rm(tmp, { recursive: true, force: true });
});

describe('listDirectory', () => {
  it('liste dossiers puis vidéos, sans fichiers cachés ni non-vidéo', async () => {
    const films = await listDirectory(root, 'Films');
    expect(films.entries.map((e) => e.name)).toEqual(['Heat.1995.mkv']);
    expect(films.entries[0]).toMatchObject({ type: 'file', size: 3, path: 'Films/Heat.1995.mkv' });
    expect(films.parent).toBe('');
  });

  it('racine : parent null, dossiers triés', async () => {
    const top = await listDirectory(root);
    expect(top.parent).toBeNull();
    expect(top.entries.filter((e) => e.type === 'dir').map((e) => e.name)).toContain('Films');
  });

  it('refuse .., chemin absolu et lien symbolique sortant', async () => {
    await expect(listDirectory(root, '../secret')).rejects.toBeInstanceOf(LibraryPathError);
    await expect(listDirectory(root, '/etc')).rejects.toMatchObject({ status: 400 });
    await expect(listDirectory(root, 'evasion')).rejects.toMatchObject({ status: 400 });
    await expect(listDirectory(root, 'Films/../../secret')).rejects.toMatchObject({ status: 400 });
  });

  it('404 sur un dossier inexistant', async () => {
    await expect(listDirectory(root, 'Nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('scanVideos', () => {
  const all = [
    'Films/Heat.1995.mkv',
    'Series/Show/S01/Show.S01E01.mkv',
    'Series/Show/S01/Show.S01E02.mkv',
    'Series/Show/S01/Show.S01E10.mkv',
  ];

  it('trouve récursivement avec tri naturel, sans suivre les liens', async () => {
    const { files, next } = await scanVideos(root);
    expect(next).toBeNull();
    expect(files.map((f) => f.path)).toEqual(all);
  });

  it('expose size et mtimeMs de chaque fichier', async () => {
    const { files } = await scanVideos(root, 'Films');
    const st = await stat(path.join(root, 'Films/Heat.1995.mkv'));
    expect(files[0]).toMatchObject({ size: 3, mtimeMs: st.mtimeMs });
  });

  it('pagine avec un curseur sans oubli ni doublon', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await scanVideos(root, '', { limit: 1, cursor });
      expect(page.files.length).toBeLessThanOrEqual(1);
      seen.push(...page.files.map((f) => f.path));
      cursor = page.next ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all);
  });

  it('next est null quand la page contient exactement le reste', async () => {
    const page = await scanVideos(root, '', { limit: 4 });
    expect(page.files).toHaveLength(4);
    expect(page.next).toBeNull();
  });

  it('reprend sous un sous-dossier et reste dans ce dossier', async () => {
    const first = await scanVideos(root, 'Series', { limit: 1 });
    expect(first.next).toBe('Series/Show/S01/Show.S01E01.mkv');
    const rest = await scanVideos(root, 'Series', { cursor: first.next! });
    expect(rest.files.map((f) => f.path)).toEqual(all.slice(2));
  });

  it('refuse un curseur invalide ou hors du dossier scanné', async () => {
    for (const cursor of ['', '../secret/leak.mkv', 'Films/../../secret/leak.mkv', '/etc/passwd', 'a//b', './a', 'a/\0b']) {
      await expect(scanVideos(root, '', { cursor }), cursor).rejects.toMatchObject({ status: 400 });
    }
    await expect(scanVideos(root, 'Series', { cursor: 'Films/Heat.1995.mkv' })).rejects.toMatchObject({ status: 400 });
  });

  it('refuse un limit hors bornes', async () => {
    for (const limit of [0, -1, 5001, 1.5, Number.NaN]) {
      await expect(scanVideos(root, '', { limit })).rejects.toBeInstanceOf(LibraryPathError);
    }
  });

  it('respecte maxDepth', async () => {
    const deep = path.join(tmp, 'deep');
    await mkdir(path.join(deep, 'a', 'b'), { recursive: true });
    await writeFile(path.join(deep, 'top.mkv'), 'x');
    await writeFile(path.join(deep, 'a', 'one.mkv'), 'x');
    await writeFile(path.join(deep, 'a', 'b', 'two.mkv'), 'x');
    const paths = async (maxDepth: number) => (await scanVideos(deep, '', { maxDepth })).files.map((f) => f.path);
    expect(await paths(0)).toEqual(['top.mkv']);
    expect(await paths(1)).toEqual(['a/one.mkv', 'top.mkv']);
    expect(await paths(2)).toEqual(['a/b/two.mkv', 'a/one.mkv', 'top.mkv']);
  });

  it('parcourt page par page un arbre de plus de 5000 fichiers, sans relire ce qui précède', async () => {
    const big = path.join(tmp, 'big');
    const expected = new Set<string>();
    for (const dir of ['d1', 'd2', 'd3', 'd3/sub']) {
      await mkdir(path.join(big, dir), { recursive: true });
      const names = Array.from({ length: 1400 }, (_, i) => `f${i}.mkv`);
      await Promise.all(names.map((n) => writeFile(path.join(big, dir, n), '')));
      names.forEach((n) => expected.add(`${dir}/${n}`));
    }
    expect(expected.size).toBeGreaterThan(5000 - 1);
    await writeFile(path.join(big, 'root.mkv'), '');
    expected.add('root.mkv');

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await scanVideos(big, '', { limit: 999, cursor });
      seen.push(...page.files.map((f) => f.path));
      cursor = page.next ?? undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(Math.ceil(expected.size / 999));
    expect(new Set(seen).size).toBe(seen.length);
    expect(new Set(seen)).toEqual(expected);

    // Un dossier précédant le curseur n'est plus lu : illisible, la reprise réussit quand même.
    await chmod(path.join(big, 'd1'), 0);
    try {
      const page = await scanVideos(big, '', { cursor: 'd2/f5.mkv', limit: 5 });
      expect(page.files).toHaveLength(5);
    } finally {
      await chmod(path.join(big, 'd1'), 0o755);
    }
  });
});

describe('routes /api/library', () => {
  it('GET /api/library', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/library?path=Films' });
    expect(res.statusCode).toBe(200);
    expect(res.json().entries).toHaveLength(1);
  });

  it('GET /api/library/scan', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/library/scan?path=Series' });
    expect(res.json().files).toHaveLength(3);
    expect(res.json().next).toBeNull();
    expect(res.json()).not.toHaveProperty('truncated');
  });

  it('GET /api/library/scan pagine via limit et cursor', async () => {
    const first = (await app.inject({ method: 'GET', url: '/api/library/scan?limit=2' })).json();
    expect(first.files).toHaveLength(2);
    expect(typeof first.next).toBe('string');
    const second = await app.inject({ method: 'GET', url: `/api/library/scan?limit=2&cursor=${encodeURIComponent(first.next)}` });
    expect(second.statusCode).toBe(200);
    expect(second.json().files.map((f: { path: string }) => f.path)).toEqual([
      'Series/Show/S01/Show.S01E02.mkv',
      'Series/Show/S01/Show.S01E10.mkv',
    ]);
    expect(second.json().next).toBeNull();
  });

  it('scan : curseur invalide ou sortant en 400', async () => {
    for (const cursor of ['..%2Fsecret%2Fleak.mkv', '%2Fetc%2Fpasswd', 'Films%2F..%2F..%2Fsecret%2Fleak.mkv']) {
      const res = await app.inject({ method: 'GET', url: `/api/library/scan?cursor=${cursor}` });
      expect(res.statusCode, cursor).toBe(400);
      expect(res.json()).toHaveProperty('error');
    }
  });

  it('scan : limit hors bornes en 400', async () => {
    for (const limit of ['0', '5001', '-3', 'abc', '1.5']) {
      const res = await app.inject({ method: 'GET', url: `/api/library/scan?limit=${limit}` });
      expect(res.statusCode, limit).toBe(400);
    }
    expect((await app.inject({ method: 'GET', url: '/api/library/scan?limit=5000' })).statusCode).toBe(200);
  });

  it('traversée refusée en 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/library?path=..%2Fsecret' });
    expect(res.statusCode).toBe(400);
  });
});
