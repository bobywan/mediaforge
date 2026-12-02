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

describe('GET /api/providers', () => {
  it('garde id/label/configured/kinds et ajoute lastError, lastErrorAt, lastOkAt', async () => {
    const registry = new ProviderRegistry([down]);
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
      },
    ]);
  });

});
