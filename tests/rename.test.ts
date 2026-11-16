import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { applyRenames } from '../src/core/rename.js';
import { buildApp } from '../src/server/app.js';

const exists = (p: string) => stat(p).then(() => true, () => false);

function fake(id: ProviderId): MetadataProvider {
  return {
    id,
    label: id,
    isConfigured: () => id === 'tmdb' || id === 'tvmaze',
    supports: () => true,
    search: async (q) =>
      q.kind === 'movie'
        ? [{ provider: id, id: 'm1', title: 'Heat', year: 1995, type: 'movie' }]
        : [{ provider: id, id: 's1', title: 'Breaking Bad', year: 2008, type: 'series' }],
    getEpisode: async (_s, season, episode) => ({ season, episode, title: `Ep ${episode}` }),
  };
}

let tmp: string;
let root: string;
let app: FastifyInstance;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'mf-ren-'));
  root = path.join(tmp, 'media');
  await mkdir(path.join(root, 'vrac'), { recursive: true });
  await mkdir(path.join(tmp, 'dehors'));
  await writeFile(path.join(root, 'vrac', 'Heat.1995.1080p.BluRay.mkv'), 'film');
  await writeFile(path.join(root, 'vrac', 'Breaking.Bad.S01E02.720p.mkv'), 'ep2');
  await writeFile(path.join(root, 'vrac', 'Breaking.Bad.S01E03.720p.mkv'), 'ep3');
  await writeFile(path.join(root, 'vrac', 'a.mkv'), 'a');
  await writeFile(path.join(root, 'vrac', 'b.mkv'), 'b');
  await symlink(path.join(tmp, 'dehors'), path.join(root, 'lien'));
  const registry = new ProviderRegistry(['tmdb', 'tvmaze', 'anidb', 'omdb'].map((i) => fake(i as ProviderId)));
  app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }), registry });
});
afterAll(() => app.close());

describe('applyRenames', () => {
  it('déplace, crée les dossiers, refuse d’écraser', async () => {
    const [ok] = await applyRenames(root, [{ from: 'vrac/a.mkv', to: 'Neuf/Sous/a.mkv' }]);
    expect(ok?.status).toBe('renamed');
    expect(await readFile(path.join(root, 'Neuf/Sous/a.mkv'), 'utf8')).toBe('a');
    expect(await exists(path.join(root, 'vrac/a.mkv'))).toBe(false);

    const [clash] = await applyRenames(root, [{ from: 'vrac/b.mkv', to: 'Neuf/Sous/a.mkv' }]);
    expect(clash).toMatchObject({ status: 'error', error: 'La destination existe déjà.' });
    expect(await readFile(path.join(root, 'Neuf/Sous/a.mkv'), 'utf8')).toBe('a');
    expect(await exists(path.join(root, 'vrac/b.mkv'))).toBe(true);
  });

  it('refuse toute sortie de la racine', async () => {
    const out = await applyRenames(root, [
      { from: 'vrac/b.mkv', to: '../dehors/b.mkv' },
      { from: 'vrac/b.mkv', to: '/tmp/b.mkv' },
      { from: 'vrac/b.mkv', to: 'lien/b.mkv' },
      { from: '../dehors/x.mkv', to: 'x.mkv' },
    ]);
    expect(out.every((r) => r.status === 'error')).toBe(true);
    expect(await exists(path.join(tmp, 'dehors/b.mkv'))).toBe(false);
    expect(await exists(path.join(root, 'vrac/b.mkv'))).toBe(true);
  });

  it('refuse un fichier non vidéo comme destination ou source', async () => {
    await writeFile(path.join(root, 'vrac', 'note.txt'), 'x');
    const out = await applyRenames(root, [
      { from: 'vrac/note.txt', to: 'note.mkv' },
      { from: 'vrac/b.mkv', to: 'b.txt' },
    ]);
    expect(out.map((r) => r.status)).toEqual(['error', 'error']);
  });
});

describe('API /api/rename', () => {
  it('plan : film, épisodes, conflits dans le lot', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/rename/plan',
      payload: {
        files: ['vrac/Heat.1995.1080p.BluRay.mkv', 'vrac/Breaking.Bad.S01E02.720p.mkv', 'vrac/Breaking.Bad.S01E03.720p.mkv'],
      },
    });
    expect(res.statusCode).toBe(200);
    const { items } = res.json();
    expect(items[0]).toMatchObject({ status: 'ready', destination: 'Films/Heat (1995)/Heat (1995).mkv' });
    expect(items[1]).toMatchObject({
      status: 'ready',
      destination: 'Séries/Breaking Bad (2008)/Saison 01/Breaking Bad - S01E02 - Ep 2.mkv',
    });
    expect(items[2].destination).toContain('S01E03 - Ep 3');
  });

  it('plan : détecte une destination déjà prise dans le lot', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/rename/plan',
      payload: { files: ['vrac/Heat.1995.1080p.BluRay.mkv', 'vrac/Heat.1995.720p.mkv'] },
    });
    const { items } = res.json();
    expect(items[0].status).toBe('ready');
    expect(items[1]).toMatchObject({ status: 'conflict' });
  });

  it('apply puis annulation (opérations inversées)', async () => {
    const ops = [{ from: 'vrac/Heat.1995.1080p.BluRay.mkv', to: 'Films/Heat (1995)/Heat (1995).mkv' }];
    const a = await app.inject({ method: 'POST', url: '/api/rename/apply', payload: { operations: ops } });
    expect(a.json().results[0].status).toBe('renamed');
    const undo = await app.inject({
      method: 'POST',
      url: '/api/rename/apply',
      payload: { operations: ops.map((o) => ({ from: o.to, to: o.from })) },
    });
    expect(undo.json().results[0].status).toBe('renamed');
    expect(await readFile(path.join(root, ops[0]!.from), 'utf8')).toBe('film');
  });

  it('validation du corps', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/rename/apply', payload: { operations: [] } });
    expect(res.statusCode).toBe(400);
  });
});
