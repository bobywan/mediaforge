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
    add.run('Arcane/Saison 2/Arcane.S02E01.mkv', 200, 'ok', null, match('94605'), 0);
    add.run('Arcane/Saison 1/Arcane.S01E02.mkv', 100, 'to_rename', 'Series/Arcane (2021)/Season 01/Arcane - S01E02.mkv', match('94605'), 2);
    add.run('Arcane/Saison 1/Arcane.S01E01.mkv', 100, 'ok', null, match('94605'), null);
    add.run('Autre/Autre.S01E01.mkv', 50, 'ok', null, match('1'), 0);

    const res = await app.inject({ url: '/api/index/library/episodes?provider=tmdb&id=94605' });
    expect(res.statusCode).toBe(200);
    expect(res.json().files).toEqual([
      { path: 'Arcane/Saison 1/Arcane.S01E01.mkv', size: 100, state: 'ok', tracks: null, season: 1, episodes: [1] },
      { path: 'Arcane/Saison 1/Arcane.S01E02.mkv', size: 100, state: 'to_rename', tracks: 2, season: 1, episodes: [2], destination: 'Series/Arcane (2021)/Season 01/Arcane - S01E02.mkv' },
      { path: 'Arcane/Saison 2/Arcane.S02E01.mkv', size: 200, state: 'ok', tracks: 0, season: 2, episodes: [1] },
    ]);
  });

  it('400 si le fournisseur ou l\'id manque ou est vide', async () => {
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }), cache: new ApiCache(':memory:') });
    for (const q of ['', '?provider=tmdb', '?provider=tmdb&id=', '?id=1', `?provider=tmdb&id=${'x'.repeat(65)}`]) {
      expect((await app.inject({ url: '/api/index/library/episodes' + q })).statusCode, q).toBe(400);
    }
  });

  it('503 sans index', async () => {
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }) });
    expect((await app.inject({ url: '/api/index/library/episodes?provider=tmdb&id=1' })).statusCode).toBe(503);
  });
});
