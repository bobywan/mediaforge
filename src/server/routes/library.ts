import type { FastifyInstance, FastifyReply } from 'fastify';
import { DEFAULT_SCAN_LIMIT, LibraryPathError, MAX_SCAN_LIMIT, listDirectory, scanVideos } from '../../core/library.js';

const querySchema = {
  type: 'object',
  properties: { path: { type: 'string', maxLength: 2048, default: '' } },
} as const;

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof LibraryPathError) return reply.code(err.status).send({ error: err.message });
  throw err;
}

const scanQuerySchema = {
  type: 'object',
  properties: {
    path: { type: 'string', maxLength: 2048, default: '' },
    cursor: { type: 'string', minLength: 1, maxLength: 4096 },
    limit: { type: 'integer', minimum: 1, maximum: MAX_SCAN_LIMIT, default: DEFAULT_SCAN_LIMIT },
  },
} as const;

export function registerLibraryRoutes(app: FastifyInstance, mediaRoot: string, maxScanDepth: number): void {
  app.get<{ Querystring: { path?: string } }>(
    '/api/library',
    { schema: { querystring: querySchema } },
    async (request, reply) => {
      try {
        return await listDirectory(mediaRoot, request.query.path ?? '');
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Querystring: { path?: string; cursor?: string; limit?: number } }>(
    '/api/library/scan',
    { schema: { querystring: scanQuerySchema } },
    async (request, reply) => {
      try {
        const { path, cursor, limit } = request.query;
        return await scanVideos(mediaRoot, path ?? '', { cursor, limit, maxDepth: maxScanDepth });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );
}
