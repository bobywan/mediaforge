import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { MediaMatch, ProviderId } from '../../api/provider.js';
import type { ProviderRegistry } from '../../api/registry.js';
import type { Config } from '../../config/env.js';
import { applyRenames, type RenameOp } from '../../core/rename.js';
import { toResult } from '../indexer.js';
import type { LibraryIndex } from '../libraryIndex.js';
import { planFiles } from '../planService.js';

const PROVIDER_IDS: ProviderId[] = ['tmdb', 'tvmaze', 'anidb', 'omdb'];

export function registerRenameRoutes(app: FastifyInstance, registry: ProviderRegistry, config: Config, index?: LibraryIndex): void {
  app.post<{ Body: { files: string[]; provider?: string; choice?: MediaMatch } }>(
    '/api/rename/plan',
    {
      schema: {
        body: {
          type: 'object',
          required: ['files'],
          properties: {
            files: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'string', minLength: 1, maxLength: 2048 } },
            provider: { type: 'string', enum: ['auto', ...PROVIDER_IDS] },
            // Association choisie à la main (un résultat de /api/match) : remplace la recherche automatique.
            choice: {
              type: 'object',
              required: ['provider', 'id', 'title', 'type'],
              properties: {
                provider: { type: 'string', enum: PROVIDER_IDS },
                id: { type: 'string', minLength: 1, maxLength: 64 },
                title: { type: 'string', minLength: 1, maxLength: 512 },
                year: { type: 'integer' },
                type: { type: 'string', enum: ['movie', 'series'] },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const { items, transient } = await planFiles(registry, config, request.body.files, request.body.provider ?? 'auto', request.log, request.body.choice, index ? (f) => index.folderMatch(f) : undefined);
      if (request.body.choice && index) {
        try {
          // L'association choisie survit au rechargement de la liste et aux scans suivants (tant que le fichier ne change pas).
          index.setChoice(new Map(items.filter((i) => !transient.has(i)).map((i) => [i.source, toResult(i)])));
        } catch (err) {
          request.log.warn({ err }, "Index de la bibliothèque non mis à jour après choix d'association");
        }
      }
      return { items };
    },
  );

  app.post<{ Body: { operations: RenameOp[] } }>(
    '/api/rename/apply',
    {
      schema: {
        body: {
          type: 'object',
          required: ['operations'],
          properties: {
            operations: {
              type: 'array',
              minItems: 1,
              maxItems: 1000,
              items: {
                type: 'object',
                required: ['from', 'to'],
                properties: {
                  from: { type: 'string', minLength: 1, maxLength: 2048 },
                  to: { type: 'string', minLength: 1, maxLength: 2048 },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const results = await applyRenames(config.mediaRoot, request.body.operations, config.scanMinAgeMinutes * 60_000);
      const done = results.filter((r) => r.status === 'renamed');
      request.log.info({ renamed: done.length, total: results.length }, 'Renommage appliqué');
      try {
        // Les lignes d'index de la source et de la destination sont périmées : le prochain scan les re-vérifie.
        index?.forget(done.flatMap((r) => [path.posix.normalize(r.from), path.posix.normalize(r.to)]));
        // Les erreurs du dernier lot remplacent les précédentes (un lot réussi les efface) : elles survivent au redémarrage, la section Renommer les relit.
        index?.replaceErrors('rename', results.filter((r) => r.status === 'error').map((r) => ({ path: r.from, message: r.error ?? 'Échec.' })));
      } catch (err) {
        request.log.warn({ err }, "Index de la bibliothèque non mis à jour après renommage");
      }
      return { results };
    },
  );
}
