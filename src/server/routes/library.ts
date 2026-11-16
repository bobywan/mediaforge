import type { FastifyInstance, FastifyReply } from 'fastify';
import { LibraryPathError, listDirectory, scanVideos } from '../../core/library.js';

const querySchema = {
  type: 'object',
  properties: { path: { type: 'string', maxLength: 2048, default: '' } },
} as const;

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof LibraryPathError) return reply.code(err.status).send({ error: err.message });
  throw err;
}

export function registerLibraryRoutes(app: FastifyInstance, mediaRoot: string): void {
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

  app.get<{ Querystring: { path?: string } }>(
    '/api/library/scan',
    { schema: { querystring: querySchema } },
    async (request, reply) => {
      try {
        return await scanVideos(mediaRoot, request.query.path ?? '');
      } catch (err) {
        return fail(reply, err);
      }
    },
  );
}
