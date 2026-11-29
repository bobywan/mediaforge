import type { FastifyInstance } from 'fastify';

const VERSION = '0.1.0';

/** SHA du commit de l'image, injecté au build Docker (GIT_SHA) ; null en développement. */
const commit = process.env.GIT_SHA || null;

export function registerHealthRoutes(app: FastifyInstance): void {
  app.get('/api/health', async () => ({ status: 'ok', version: VERSION, commit }));
}
