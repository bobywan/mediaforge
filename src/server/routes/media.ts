import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isVideo, LibraryPathError, resolveInRoot } from '../../core/library.js';
import { MediaToolError, probeTracks } from '../../core/media/probe.js';
import { stripQuebecAudio } from '../../core/media/strip.js';
import { isRelPath } from './libraryIndex.js';

const relPath = { type: 'string', minLength: 1, maxLength: 2048 } as const;

/** Chemin relatif validé (pas de traversée, sous MEDIA_ROOT, fichier vidéo existant) → chemin absolu réel. */
async function resolveVideo(mediaRoot: string, rel: string): Promise<string> {
  if (!isRelPath(rel)) throw new LibraryPathError('Chemin invalide.', 400);
  const { abs } = await resolveInRoot(mediaRoot, rel);
  if (!isVideo(abs) || !(await stat(abs)).isFile()) throw new LibraryPathError('Le chemin doit désigner un fichier vidéo.', 400);
  return abs;
}

function fail(request: FastifyRequest, reply: FastifyReply, err: unknown) {
  if (err instanceof LibraryPathError) return reply.code(err.status).send({ error: err.message });
  if (err instanceof MediaToolError) {
    if (err.status >= 500) request.log.error({ err }, 'Outil média en échec');
    return reply.code(err.status).send({ error: err.message });
  }
  throw err;
}

export function registerMediaRoutes(app: FastifyInstance, mediaRoot: string, minAgeMs: number): void {
  app.get<{ Querystring: { path: string } }>(
    '/api/media/tracks',
    { schema: { querystring: { type: 'object', required: ['path'], properties: { path: relPath } } } },
    async (request, reply) => {
      try {
        const abs = await resolveVideo(mediaRoot, request.query.path);
        return { path: request.query.path, ...(await probeTracks(abs)) };
      } catch (err) {
        return fail(request, reply, err);
      }
    },
  );

  app.post<{ Body: { path: string; dryRun?: boolean } }>(
    '/api/media/strip-quebec',
    { schema: { body: { type: 'object', required: ['path'], properties: { path: relPath, dryRun: { type: 'boolean' } } } } },
    async (request, reply) => {
      try {
        const abs = await resolveVideo(mediaRoot, request.body.path);
        const result = await stripQuebecAudio(abs, { dryRun: request.body.dryRun, minAgeMs });
        if (!result.dryRun) request.log.info({ path: request.body.path, removed: result.removed.length, bytesBefore: result.bytesBefore, bytesAfter: result.bytesAfter }, 'Pistes audio VFQ retirées');
        return result;
      } catch (err) {
        return fail(request, reply, err);
      }
    },
  );
}
