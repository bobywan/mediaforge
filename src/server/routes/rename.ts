import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { MediaMatch } from '../../api/provider.js';
import type { ProviderRegistry } from '../../api/registry.js';
import type { Config } from '../../config/env.js';
import { applyRenames, type RenameOp } from '../../core/rename.js';
import { toResult } from '../indexer.js';
import type { LibraryIndex } from '../libraryIndex.js';
import { planFiles } from '../planService.js';
import type { ProbeCache } from '../probeCache.js';
import { PROVIDER_IDS } from './match.js';

export function registerRenameRoutes(app: FastifyInstance, registry: ProviderRegistry, config: Config, index?: LibraryIndex, probes?: ProbeCache): void {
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
          // L'association choisie survit au rechargement de la liste et aux scans suivants (mémorisée par chemin, voir `manual_matches`).
          index.setChoice(new Map(items.filter((i) => !transient.has(i)).map((i) => [i.source, toResult(i)])), request.body.choice);
        } catch (err) {
          request.log.warn({ err }, "Index de la bibliothèque non mis à jour après choix d'association");
        }
      }
      return { items };
    },
  );

  // Opérations qui annulent le dernier renommage : le bouton « Annuler » survit au rechargement de la page.
  app.get('/api/rename/undo', async () => ({ operations: index?.lastRename() ?? [] }));

  app.post<{ Body: { operations: RenameOp[]; undo?: boolean } }>(
    '/api/rename/apply',
    {
      schema: {
        body: {
          type: 'object',
          required: ['operations'],
          properties: {
            // true : ces opérations annulent le dernier renommage ; le journal ne garde que celles restées en échec.
            undo: { type: 'boolean' },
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
      const results = await applyRenames(config.mediaRoot, request.body.operations, config.scanMinAgeMinutes * 60_000, index && ((rel, size, mtimeMs) => index.isOurWrite(rel, size, mtimeMs)));
      const done = results.filter((r) => r.status === 'renamed');
      request.log.info({ renamed: done.length, total: results.length }, 'Renommage appliqué');
      try {
        // La ligne d'index, la sonde et le choix manuel suivent le fichier (annulation comprise) : la liste est à jour sans nouveau scan, la destination n'est ni re-cherchée ni re-sondée.
        const moves = done.map((r) => ({ from: path.posix.normalize(r.from), to: path.posix.normalize(r.to) }));
        // shortcut: trois écritures séparées, une erreur au milieu laisse un état mixte que le scan suivant corrige ; tout regrouper dans une transaction si cela arrive.
        index?.moveRows(moves);
        index?.moveChoices(moves);
        for (const m of moves) probes?.move(m.from, m.to);
        // Les erreurs du dernier lot remplacent les précédentes (un lot réussi les efface) : elles survivent au redémarrage, la section Renommer les relit.
        index?.replaceErrors('rename', results.filter((r) => r.status === 'error').map((r) => ({ path: r.from, message: r.error ?? 'Échec.' })));
        // shortcut: un renommage envoyé en plusieurs requêtes (plus de 1000 fichiers) ne garde que la dernière dans le journal ; ajouter un mode « ajout » si besoin.
        if (request.body.undo) {
          const reverted = new Set(results.filter((r) => r.status !== 'error').map((r) => `${r.from}\0${r.to}`));
          index?.setLastRename(index.lastRename().filter((op) => !reverted.has(`${op.from}\0${op.to}`)));
        } else if (done.length > 0) {
          index?.setLastRename(done.map((r) => ({ from: r.to, to: r.from })).reverse());
        }
      } catch (err) {
        request.log.warn({ err }, "Index de la bibliothèque non mis à jour après renommage");
      }
      return { results };
    },
  );
}
