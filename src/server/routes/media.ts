import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isVideo, LibraryPathError, resolveInRoot } from '../../core/library.js';
import { MediaToolError, probeTracks } from '../../core/media/probe.js';
import { stripQuebecAudio, type StripResult } from '../../core/media/strip.js';
import type { LibraryIndex } from '../libraryIndex.js';
import type { StripBatchJob } from '../stripBatch.js';
import { isRelPath } from './libraryIndex.js';

const relPath = { type: 'string', minLength: 1, maxLength: 2048 } as const;

/** Chemin relatif validé (pas de traversée, sous MEDIA_ROOT, fichier vidéo existant) → chemin absolu réel. */
async function resolveVideo(mediaRoot: string, rel: string): Promise<string> {
  if (!isRelPath(rel)) throw new LibraryPathError('Chemin invalide.', 400);
  const { abs } = await resolveInRoot(mediaRoot, rel);
  if (!isVideo(abs) || !(await stat(abs)).isFile()) throw new LibraryPathError('Le chemin doit désigner un fichier vidéo.', 400);
  return abs;
}

/** Appelé après un retrait réussi avec la nouvelle taille et date du fichier (caches de sonde, d'analyse et d'index à rafraîchir). */
export type OnStripped = (rel: string, size: number, mtimeMs: number) => void;

/** VO (ISO 639-1) d'un fichier relatif ; `null` : inconnue ou retrait par langue désactivé (jamais de retrait de langue sans VO). */
export type ResolveVo = (rel: string) => Promise<string | null>;

/** Retrait des pistes VFQ, d'audiodescription et d'autres langues d'un fichier relatif (mêmes gardes de chemin que les routes) ; prévient `onStripped` si le fichier a vraiment été réécrit. */
export async function stripVideo(mediaRoot: string, rel: string, opts: { dryRun?: boolean | undefined; minAgeMs: number; resolveVo: ResolveVo }, onStripped: OnStripped): Promise<StripResult> {
  const abs = await resolveVideo(mediaRoot, rel);
  const result = await stripQuebecAudio(abs, { dryRun: opts.dryRun, minAgeMs: opts.minAgeMs, originalLanguage: await opts.resolveVo(rel) });
  if (!result.dryRun) {
    const { size, mtimeMs } = await stat(abs);
    onStripped(rel, size, mtimeMs);
  }
  return result;
}

function fail(request: FastifyRequest, reply: FastifyReply, err: unknown) {
  if (err instanceof LibraryPathError) return reply.code(err.status).send({ error: err.message });
  if (err instanceof MediaToolError) {
    if (err.status >= 500) request.log.error({ err }, 'Outil média en échec');
    return reply.code(err.status).send({ error: err.message });
  }
  throw err;
}

export function registerMediaRoutes(app: FastifyInstance, mediaRoot: string, minAgeMs: number, batch: StripBatchJob, onStripped: OnStripped, resolveVo: ResolveVo, index?: LibraryIndex): void {
  app.get<{ Querystring: { path: string } }>(
    '/api/media/tracks',
    { schema: { querystring: { type: 'object', required: ['path'], properties: { path: relPath } } } },
    async (request, reply) => {
      try {
        const abs = await resolveVideo(mediaRoot, request.query.path);
        const originalLanguage = await resolveVo(request.query.path);
        return { path: request.query.path, originalLanguage, ...(await probeTracks(abs, originalLanguage)) };
      } catch (err) {
        return fail(request, reply, err);
      }
    },
  );

  // Les chemins `strip-quebec*` sont historiques (à l'origine seul l'audio VFQ était retiré) : conservés pour ne pas casser l'API ; ils retirent aussi sous-titres VFQ, audiodescription et pistes d'une autre langue que la VO et le français.
  app.post<{ Body: { path: string; dryRun?: boolean } }>(
    '/api/media/strip-quebec',
    { schema: { body: { type: 'object', required: ['path'], properties: { path: relPath, dryRun: { type: 'boolean' } } } } },
    async (request, reply) => {
      try {
        const result = await stripVideo(mediaRoot, request.body.path, { dryRun: request.body.dryRun, minAgeMs, resolveVo }, onStripped);
        if (!result.dryRun) request.log.info({ path: request.body.path, removed: result.removed.length, bytesBefore: result.bytesBefore, bytesAfter: result.bytesAfter }, 'Pistes VFQ / audiodescription retirées');
        return result;
      } catch (err) {
        return fail(request, reply, err);
      }
    },
  );

  // Lot : `paths` (tout est validé avant de démarrer : un seul chemin invalide refuse tout le lot) ou `fromIndex` (tous les fichiers à nettoyer de l'index ;
  // un fichier disparu depuis devient une erreur de son élément, pas un refus du lot). `prefix` (avec `fromIndex`) : seulement sous ce dossier.
  app.post<{ Body: { paths?: string[]; fromIndex?: boolean; prefix?: string } }>(
    '/api/media/strip-quebec/batch',
    {
      schema: {
        body: {
          type: 'object',
          properties: { paths: { type: 'array', minItems: 1, maxItems: 1000, items: relPath }, fromIndex: { type: 'boolean' }, prefix: relPath },
        },
      },
    },
    async (request, reply) => {
      const { fromIndex } = request.body;
      if ((request.body.paths === undefined) === (fromIndex !== true)) return reply.code(400).send({ error: 'Fournir exactement un de `paths` ou `fromIndex: true`.' });
      if (fromIndex && !index) return reply.code(503).send({ error: 'Index de la bibliothèque indisponible : aucune base de données configurée.' });
      const { prefix } = request.body; // avec `fromIndex` seulement : restreint le lot à un dossier (ou un fichier)
      if (fromIndex && prefix !== undefined && !isRelPath(prefix)) return reply.code(400).send({ error: 'Chemin invalide.' });
      const paths = fromIndex ? index!.cleanPaths(prefix) : [...new Set(request.body.paths)];
      if (paths.length === 0) return { started: false, total: 0 };
      try {
        if (!fromIndex) for (const p of paths) await resolveVideo(mediaRoot, p);
      } catch (err) {
        return fail(request, reply, err);
      }
      if (!batch.start(paths)) return reply.code(409).send({ error: 'Un retrait en lot est déjà en cours.' });
      return reply.code(202).send({ started: true, total: paths.length });
    },
  );

  app.get('/api/media/strip-quebec/batch', async () => batch.snapshot());

  // Route isolée : corps ignoré, donc un POST vide avec `Content-Type: application/json` est accepté (voir /api/analysis/stop).
  void app.register(async (scoped) => {
    scoped.addContentTypeParser('application/json', (_request, _payload, done) => done(null, undefined));
    scoped.post('/api/media/strip-quebec/batch/cancel', async () => ({ cancelled: batch.cancel() }));
  });
}
