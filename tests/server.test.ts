import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }) });
});
afterAll(() => app.close());

describe('API', () => {
  it('GET /api/health', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', commit: null });
  });

  it('POST /api/parse', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/parse',
      payload: { filename: 'Show.Name.S01E02.720p.WEB-DL.mkv' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ title: 'Show Name', season: 1, episodes: [2], kind: 'episode' });
  });

  it('POST /api/parse refuse un corps invalide', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/parse', payload: {} });
    expect(res.statusCode).toBe(400);
  });

  it('GET /api/providers liste les fournisseurs', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/providers' });
    const body = res.json<Array<{ id: string; configured: boolean }>>();
    expect(body.map((p) => p.id)).toEqual(['tmdb', 'tvmaze', 'anidb', 'omdb']);
    expect(body.find((p) => p.id === 'tvmaze')?.configured).toBe(true);
  });

  it('sert la page d\'accueil', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
  });
});

describe('loadConfig', () => {
  it('applique les valeurs par défaut et ignore les variables vides', () => {
    const config = loadConfig({ TMDB_API_KEY: '  ' });
    expect(config).toMatchObject({ port: 3000, host: '0.0.0.0', tmdbApiKey: undefined });
  });

  it('rejette un port invalide', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/Configuration invalide/);
  });

  it('MAX_SCAN_DEPTH : défaut 20, entier de 1 à 64', () => {
    expect(loadConfig({}).maxScanDepth).toBe(20);
    expect(loadConfig({ MAX_SCAN_DEPTH: '64' }).maxScanDepth).toBe(64);
    for (const v of ['0', '65', '2.5', 'abc']) expect(() => loadConfig({ MAX_SCAN_DEPTH: v })).toThrow(/Configuration invalide/);
  });

  it('SCAN_INTERVAL_MINUTES (défaut 0, entier >= 0) et SCAN_BATCH (défaut 200, 1 à 2000)', () => {
    expect(loadConfig({})).toMatchObject({ scanIntervalMinutes: 0, scanBatch: 200 });
    expect(loadConfig({ SCAN_INTERVAL_MINUTES: '30', SCAN_BATCH: '2000' })).toMatchObject({ scanIntervalMinutes: 30, scanBatch: 2000 });
    for (const v of ['-1', '1.5', 'abc', '99999']) expect(() => loadConfig({ SCAN_INTERVAL_MINUTES: v })).toThrow(/Configuration invalide/);
    for (const v of ['0', '2001', '2.5', 'abc']) expect(() => loadConfig({ SCAN_BATCH: v })).toThrow(/Configuration invalide/);
  });

  it('SCAN_DRAIN : true par défaut (variable vide comprise), false = un lot par run', () => {
    expect(loadConfig({}).scanDrain).toBe(true);
    expect(loadConfig({ SCAN_DRAIN: '' }).scanDrain).toBe(true);
    expect(loadConfig({ SCAN_DRAIN: 'true' }).scanDrain).toBe(true);
    expect(loadConfig({ SCAN_DRAIN: 'false' }).scanDrain).toBe(false);
    expect(() => loadConfig({ SCAN_DRAIN: 'peut-être' })).toThrow(/Configuration invalide/);
  });
});
