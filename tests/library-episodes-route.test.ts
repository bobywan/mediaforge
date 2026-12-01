import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ApiCache } from '../src/api/cache.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';

let app: FastifyInstance;
afterEach(() => app.close());

const match = (id: string) => JSON.stringify({ provider: 'tmdb', id, title: 'Arcane', year: 2021, score: 0.9, type: 'series' });

describe('GET /api/index/library/episodes', () => {
  it('liste les fichiers du titre avec saison, épisodes, taille, état et pistes à retirer, triés par saison puis épisode', async () => {
    const cache = new ApiCache(':memory:');
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }), cache });
    const add = cache.db.prepare('INSERT INTO files (path, size, mtime, state, destination, match_json, tracks_to_remove) VALUES (?, ?, 1, ?, ?, ?, ?)');
    add.run('Series/Arcane/Saison 2/Arcane.S02E01.mkv', 200, 'ok', null, match('94605'), 0);
    add.run('Series/Arcane/Saison 1/Arcane.S01E02.mkv', 100, 'to_rename', 'Series/Arcane (2021)/Season 01/Arcane - S01E02.mkv', match('94605'), 2);
    add.run('Series/Arcane/Saison 1/Arcane.S01E01.mkv', 100, 'ok', null, match('94605'), null);
    add.run('Series/Autre/Autre.S01E01.mkv', 50, 'ok', null, match('1'), 0);

    const res = await app.inject({ url: '/api/index/library/episodes?provider=tmdb&id=94605&folder=Series%2FArcane' });
    expect(res.statusCode).toBe(200);
    expect(res.json().files).toEqual([
      { path: 'Series/Arcane/Saison 1/Arcane.S01E01.mkv', size: 100, state: 'ok', tracks: null, season: 1, episodes: [1] },
      { path: 'Series/Arcane/Saison 1/Arcane.S01E02.mkv', size: 100, state: 'to_rename', tracks: 2, season: 1, episodes: [2], destination: 'Series/Arcane (2021)/Season 01/Arcane - S01E02.mkv' },
      { path: 'Series/Arcane/Saison 2/Arcane.S02E01.mkv', size: 200, state: 'ok', tracks: 0, season: 2, episodes: [1] },
    ]);
  });

  it('deux dossiers associés au même titre : deux cartes, chaque route ne voit que les fichiers de son dossier', async () => {
    const cache = new ApiCache(':memory:');
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }), cache });
    const add = cache.db.prepare("INSERT INTO files (path, size, mtime, state, match_json) VALUES (?, 1, 1, 'ok', ?)");
    add.run('Series/Tortues 1987/Season 01/Tortues - S01E01.mkv', match('7'));
    add.run('Series/Tortues 2003/Season 01/Tortues - S01E01.mkv', match('7'));
    add.run('Series/Tortues 2003/Season 01/Tortues - S01E02.mkv', match('7'));

    const groups = (await app.inject({ url: '/api/index/library' })).json().groups;
    expect(groups.map((g: { folder: string; library: string; files: number }) => [g.folder, g.library, g.files]).sort()).toEqual([
      ['Series/Tortues 1987', 'Series', 1],
      ['Series/Tortues 2003', 'Series', 2],
    ]);
    const q = (route: string, folder: string) => app.inject({ url: `/api/index/library/${route}?provider=tmdb&id=7&folder=${encodeURIComponent(folder)}` });
    expect((await q('episodes', 'Series/Tortues 2003')).json().files.map((f: { path: string }) => f.path)).toEqual([
      'Series/Tortues 2003/Season 01/Tortues - S01E01.mkv',
      'Series/Tortues 2003/Season 01/Tortues - S01E02.mkv',
    ]);
    expect((await q('files', 'Series/Tortues 1987')).json()).toEqual({ files: ['Series/Tortues 1987/Season 01/Tortues - S01E01.mkv'] });
    expect((await q('files', 'Series/Inconnu')).json()).toEqual({ files: [] });
    expect((await app.inject({ url: '/api/index/library/files?provider=tmdb&id=7' })).statusCode).toBe(400);
  });

  it('400 si le fournisseur ou l\'id manque ou est vide', async () => {
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }), cache: new ApiCache(':memory:') });
    for (const q of ['', '?provider=tmdb&folder=S', '?provider=tmdb&id=&folder=S', '?id=1&folder=S', `?provider=tmdb&id=${'x'.repeat(65)}&folder=S`, '?provider=tmdb&id=1', '?provider=tmdb&id=1&folder=', `?provider=tmdb&id=1&folder=${'x'.repeat(2049)}`]) {
      expect((await app.inject({ url: '/api/index/library/episodes' + q })).statusCode, q).toBe(400);
    }
  });

  it('503 sans index', async () => {
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }) });
    expect((await app.inject({ url: '/api/index/library/episodes?provider=tmdb&id=1&folder=S' })).statusCode).toBe(503);
  });
});
