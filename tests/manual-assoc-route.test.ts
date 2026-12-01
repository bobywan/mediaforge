import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ApiCache } from '../src/api/cache.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';

let app: FastifyInstance;
afterEach(() => app.close());

describe('association manuelle d’un fichier sans correspondance', () => {
  it('le choix sort le fichier de no_match : il devient à renommer et apparaît dans la bibliothèque', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'mf-assoc-'));
    mkdirSync(path.join(root, 'Films'));
    writeFileSync(path.join(root, 'Films/Inconnu.2001.mkv'), 'x');
    const cache = new ApiCache(':memory:');
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }), cache });
    cache.db
      .prepare("INSERT INTO files (path, size, mtime, state) VALUES ('Films/Inconnu.2001.mkv', 1, 1, 'no_match')")
      .run();
    const count = async (state: string) => (await app.inject({ url: `/api/index/items?state=${state}` })).json().items.length;
    expect(await count('no_match')).toBe(1);

    const choice = { provider: 'tmdb', id: '42', title: 'Le Bon Titre', year: 2001, type: 'movie' };
    const res = await app.inject({ method: 'POST', url: '/api/rename/plan', payload: { files: ['Films/Inconnu.2001.mkv'], choice } });
    expect(res.statusCode).toBe(200);
    expect(res.json().items[0]).toMatchObject({ source: 'Films/Inconnu.2001.mkv', status: 'ready' });

    expect(await count('no_match')).toBe(0);
    expect(await count('to_rename')).toBe(1);
    const groups = (await app.inject({ url: '/api/index/library' })).json().groups;
    expect(groups.map((g: { title: string; files: number }) => [g.title, g.files])).toEqual([['Le Bon Titre', 1]]);
  });
});
