import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Indexer } from '../indexer.js';
import type { LibraryIndex } from '../libraryIndex.js';

/** Chemin relatif à MEDIA_ROOT, sans `..`, sans segment vide ni chemin absolu (le fichier peut ne plus exister : pas de realpath). */
export const isRelPath = (p: string): boolean =>
  !p.includes('\0') && !path.isAbsolute(p) && !/^[a-zA-Z]:/.test(p) && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

const pathsBody = {
  type: 'object',
  required: ['paths'],
  properties: { paths: { type: 'array', minItems: 1, maxItems: 1000, items: { type: 'string', minLength: 1, maxLength: 2048 } } },
} as const;

export function registerLibraryIndexRoutes(app: FastifyInstance, index: LibraryIndex | undefined, indexer: Indexer | undefined): void {
  if (!index || !indexer) {
    app.all('/api/index/*', async (_request, reply) =>
      reply.code(503).send({ error: "Index de la bibliothèque indisponible : aucune base de données configurée." }),
    );
    return;
  }

  // Route isolée : le corps est ignoré, donc un `Content-Type: application/json` avec corps vide (bouton de l'UI, curl -X POST) est accepté.
  // Les autres routes gardent le parseur JSON strict.
  void app.register(async (scoped) => {
    scoped.addContentTypeParser('application/json', (_request, _payload, done) => done(null, undefined));
    scoped.post('/api/index/scan', async (_request, reply) => reply.code(202).send({ started: indexer.start() }));
  });

  app.get('/api/index/status', async () => ({
    running: indexer.running,
    counts: index.counts(),
    lastRunAt: indexer.lastRunAt,
    lastError: indexer.lastError,
    tooRecent: indexer.tooRecent,
    ...indexer.progress,
  }));

  app.get<{ Querystring: { state: 'to_rename' | 'no_match' | 'conflict' | 'duplicate' | 'ignored'; cursor?: string; limit: number } }>(
    '/api/index/items',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['state'],
          properties: {
            state: { type: 'string', enum: ['to_rename', 'no_match', 'conflict', 'duplicate', 'ignored'] },
            cursor: { type: 'string', minLength: 1, maxLength: 4096 },
            limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200 },
          },
        },
      },
    },
    async (request) => index.list(request.query.state, request.query.cursor, request.query.limit),
  );

  for (const [name, ignored] of [['ignore', true], ['unignore', false]] as const) {
    app.post<{ Body: { paths: string[] } }>(`/api/index/${name}`, { schema: { body: pathsBody } }, async (request, reply) => {
      if (!request.body.paths.every(isRelPath)) return reply.code(400).send({ error: 'Chemin invalide.' });
      return { updated: index.setIgnored(request.body.paths, ignored) };
    });
  }
}
