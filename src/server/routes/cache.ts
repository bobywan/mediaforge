import type { FastifyInstance } from 'fastify';
import type { ApiCache } from '../../api/cache.js';

export function registerCacheRoutes(app: FastifyInstance, cache: ApiCache | undefined): void {
  app.delete('/api/cache', async () => ({ cleared: cache?.clear() ?? 0 }));
}
