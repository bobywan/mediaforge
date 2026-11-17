import type { FastifyInstance } from 'fastify';
import type { ProviderRegistry } from '../../api/registry.js';
import type { MediaKind } from '../../core/types.js';

const KINDS: MediaKind[] = ['movie', 'episode', 'anime', 'unknown'];

export function registerProviderRoutes(app: FastifyInstance, registry: ProviderRegistry): void {
  app.get('/api/providers', async () =>
    registry.providers.map((p) => ({
      id: p.id,
      label: p.label,
      configured: p.isConfigured(),
      kinds: KINDS.filter((k) => p.supports(k)),
      ...registry.healthOf(p.id),
      details: p.details?.() ?? null,
    })),
  );
}
