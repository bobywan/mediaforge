import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ApiCache } from '../src/api/cache.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';

let app: FastifyInstance;
afterEach(() => app.close());

const config = loadConfig({ LOG_LEVEL: 'silent' });
const del = () => app.inject({ method: 'DELETE', url: '/api/cache' });

describe('DELETE /api/cache', () => {
  it('vide api_cache et renvoie le nombre d\'entrées supprimées', async () => {
    const cache = new ApiCache(':memory:');
    cache.set('a', '1', 1000);
    cache.set('b', '2', 1000);
    app = await buildApp({ config, cache });
    const res = await del();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ cleared: 2 });
    expect(cache.get('a')).toBeUndefined();
  });

  it('renvoie cleared: 0 sans cache configuré', async () => {
    app = await buildApp({ config });
    expect((await del()).json()).toEqual({ cleared: 0 });
  });
});

describe('ApiCache', () => {
  it('crée le dossier de données et persiste sur disque', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const dir = await mkdtemp(path.join(tmpdir(), 'mf-cache-'));
    try {
      const file = path.join(dir, 'sub', 'mediaforge.db');
      const first = new ApiCache(file);
      first.set('k', 'v', 60_000);
      first.close();
      const second = new ApiCache(file);
      expect(second.get('k')).toBe('v');
      second.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
