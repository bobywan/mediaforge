import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { MetadataProvider } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';
import { matchFilename } from '../src/server/matchService.js';

let app: FastifyInstance;
afterEach(() => app.close());

const down: MetadataProvider = {
  id: 'tvmaze',
  label: 'TVmaze',
  isConfigured: () => true,
  supports: () => true,
  search: async () => {
    throw new Error('HTTP 502 sur api.tvmaze.com');
  },
};
const withDetails: MetadataProvider = {
  id: 'anidb',
  label: 'AniDB',
  isConfigured: () => true,
  supports: () => true,
  search: async () => [],
  details: () => ({ dumpPresent: false, dumpMtime: null, blockedUntil: 123, lastDownloadError: 'x' }),
};

describe('GET /api/providers', () => {
  it('garde id/label/configured/kinds et ajoute lastError, lastErrorAt, lastOkAt, details', async () => {
    const registry = new ProviderRegistry([down, withDetails]);
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }), registry });
    await matchFilename(registry, 'Show.S01E01.mkv', 'tvmaze'); // échec en mode explicite : mémorisé aussi
    const body = (await app.inject({ url: '/api/providers' })).json();
    expect(body).toEqual([
      {
        id: 'tvmaze',
        label: 'TVmaze',
        configured: true,
        kinds: ['movie', 'episode', 'anime', 'unknown'],
        lastError: 'HTTP 502 sur api.tvmaze.com',
        lastErrorAt: expect.any(Number),
        lastOkAt: null,
        details: null,
      },
      {
        id: 'anidb',
        label: 'AniDB',
        configured: true,
        kinds: ['movie', 'episode', 'anime', 'unknown'],
        lastError: null,
        lastErrorAt: null,
        lastOkAt: null,
        details: { dumpPresent: false, dumpMtime: null, blockedUntil: 123, lastDownloadError: 'x' },
      },
    ]);
  });

  it('registre réel : AniDB expose l’état du dump dans details', async () => {
    app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', ANIDB_CLIENT: 'c', DATA_DIR: '/nonexistent-mf' }) });
    const anidb = (await app.inject({ url: '/api/providers' })).json().find((p: { id: string }) => p.id === 'anidb');
    expect(anidb).toMatchObject({ configured: true, details: { dumpPresent: false, dumpMtime: null, blockedUntil: null } });
  });
});
