import type { FastifyInstance } from 'fastify';

const VERSION = '0.1.0';

export function registerHealthRoutes(app: FastifyInstance): void {
  app.get('/api/health', async () => ({ status: 'ok', version: VERSION }));
}
