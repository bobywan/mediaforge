import { createRequire } from 'node:module';
import type { FastifyInstance } from 'fastify';

/** Version de package.json : source unique, aussi utilisée pour le tag Git et l'image Docker. */
const VERSION = (createRequire(import.meta.url)('../../../package.json') as { version: string }).version;

/** SHA du commit de l'image, injecté au build Docker (GIT_SHA) ; null en développement. */
const commit = process.env.GIT_SHA || null;

export function registerHealthRoutes(app: FastifyInstance): void {
  app.get('/api/health', async () => ({ status: 'ok', version: VERSION, commit }));
}
