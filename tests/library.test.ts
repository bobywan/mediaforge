import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
  it('trouve récursivement avec tri naturel, sans suivre les liens', async () => {
    const { files, truncated } = await scanVideos(root);
    expect(truncated).toBe(false);
    expect(files.map((f) => f.path)).toEqual([
      'Films/Heat.1995.mkv',
      'Series/Show/S01/Show.S01E01.mkv',
      'Series/Show/S01/Show.S01E02.mkv',
      'Series/Show/S01/Show.S01E10.mkv',
    ]);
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
  });

  it('traversée refusée en 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/library?path=..%2Fsecret' });
    expect(res.statusCode).toBe(400);
  });
});
