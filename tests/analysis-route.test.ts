import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MetadataProvider } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';

let app: FastifyInstance;
let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'analysis-route-'));
  await writeFile(path.join(root, 'Show.S01E01.mkv'), 'x');
  const provider: MetadataProvider = {
    id: 'tvmaze',
    label: 'tvmaze',
    isConfigured: () => true,
    supports: () => true,
    search: async (q) => [{ provider: 'tvmaze', id: '1', title: q.title, type: 'series' }],
  };
  app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root }), registry: new ProviderRegistry([provider]) });
});
afterAll(async () => {
  await app.close();
  await rm(root, { recursive: true, force: true });
});

const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/analysis', payload });

describe('/api/analysis', () => {
  it('rien lancé : état vide', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/analysis' });
    expect(res.json()).toMatchObject({ running: false, total: 0, done: 0, items: [], nextSeq: 0, error: null, current: null, startedAt: null, updatedAt: null, finishedAt: null });
  });

  it('refuse dir et paths ensemble ou absents, chemins invalides, dir hors racine ou inconnu', async () => {
    expect((await post({})).statusCode).toBe(400);
    expect((await post({ dir: '', paths: ['a.mkv'] })).statusCode).toBe(400);
    expect((await post({ paths: ['../x.mkv'] })).statusCode).toBe(400);
    expect((await post({ paths: ['/etc/passwd'] })).statusCode).toBe(400);
    expect((await post({ dir: '../' })).statusCode).toBe(400);
    expect((await post({ dir: 'nope' })).statusCode).toBe(404);
    expect((await post({ dir: '', provider: 'nope' })).statusCode).toBe(400);
  });

  it('dir pointant un fichier : 400 sans job ni chemin absolu', async () => {
    const res = await post({ dir: 'Show.S01E01.mkv' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Dossier introuvable.' });
    expect((await app.inject({ method: 'GET', url: '/api/analysis' })).json()).toMatchObject({ running: false, error: null });
  });

  it('lance un job (202), expose les lignes, puis stop sans job renvoie false', async () => {
    const res = await post({ dir: '' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ started: true });
    let body = (await app.inject({ method: 'GET', url: '/api/analysis' })).json();
    for (let i = 0; i < 50 && body.running; i++) {
      await new Promise((r) => setTimeout(r, 10));
      body = (await app.inject({ method: 'GET', url: '/api/analysis' })).json();
    }
    expect(body).toMatchObject({ running: false, total: 1, done: 1, nextSeq: 1, current: null, startedAt: expect.any(Number), updatedAt: expect.any(Number), finishedAt: expect.any(Number) });
    expect(body.items[0]).toMatchObject({ seq: 1, path: 'Show.S01E01.mkv', size: 1, provider: 'tvmaze' });
    const stop = await app.inject({ method: 'POST', url: '/api/analysis/stop', headers: { 'content-type': 'application/json' } });
    expect(stop.json()).toEqual({ stopped: false });
  });
});
