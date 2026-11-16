import { stat } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { LibraryPathError, resolveInRoot } from '../../core/library.js';
import type { AnalysisJob } from '../analysisJob.js';
import { isRelPath } from './libraryIndex.js';
import { PROVIDER_IDS } from './match.js';

interface StartBody {
  dir?: string;
  paths?: string[];
  provider?: string;
}

const startBody = {
  type: 'object',
  properties: {
    dir: { type: 'string', maxLength: 2048 },
    paths: { type: 'array', minItems: 1, maxItems: 50000, items: { type: 'string', minLength: 1, maxLength: 2048 } },
    provider: { type: 'string', enum: ['auto', ...PROVIDER_IDS] },
  },
} as const;

export function registerAnalysisRoutes(app: FastifyInstance, job: AnalysisJob, mediaRoot: string): void {
  app.post<{ Body: StartBody }>('/api/analysis', { schema: { body: startBody } }, async (request, reply) => {
    const { dir, paths, provider } = request.body;
    if ((dir === undefined) === (paths === undefined)) return reply.code(400).send({ error: 'Fournir exactement un de `dir` ou `paths`.' });
    if (paths && !paths.every(isRelPath)) return reply.code(400).send({ error: 'Chemin invalide.' });
    if (dir !== undefined) {
      try {
        const { abs } = await resolveInRoot(mediaRoot, dir);
        if (!(await stat(abs)).isDirectory()) return reply.code(400).send({ error: 'Dossier introuvable.' });
      } catch (err) {
        if (err instanceof LibraryPathError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    }
    const started = job.start({ dir, paths, provider });
    return reply.code(started ? 202 : 200).send({ started });
  });

  // Route isolée : corps ignoré, donc un POST vide avec `Content-Type: application/json` est accepté (voir /api/index/scan).
  void app.register(async (scoped) => {
    scoped.addContentTypeParser('application/json', (_request, _payload, done) => done(null, undefined));
    scoped.post('/api/analysis/stop', async () => ({ stopped: job.stop() }));
  });

  app.get<{ Querystring: { after: number } }>(
    '/api/analysis',
    { schema: { querystring: { type: 'object', properties: { after: { type: 'integer', minimum: 0, default: 0 } } } } },
    async (request) => job.snapshot(request.query.after),
  );
}
