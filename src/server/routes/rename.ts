import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ProviderId } from '../../api/provider.js';
import type { ProviderRegistry } from '../../api/registry.js';
import type { Config } from '../../config/env.js';
import { LibraryPathError } from '../../core/library.js';
import { buildDestination } from '../../core/namer.js';
import { applyRenames, pathExists, resolveNewPath, type RenameOp } from '../../core/rename.js';
import { matchFilename, type SearchCache } from '../matchService.js';

const PROVIDER_IDS: ProviderId[] = ['tmdb', 'tvmaze', 'anidb', 'omdb'];
/** En dessous, la proposition n'est pas cochée par défaut. */
const REVIEW_THRESHOLD = 0.6;
const CONCURRENCY = 4;

export type PlanStatus = 'ready' | 'review' | 'unchanged' | 'conflict' | 'no-match' | 'error';

export interface PlanItem {
  source: string;
  status: PlanStatus;
  destination?: string;
  message?: string;
  match?: { provider: ProviderId; id: string; title: string; year?: number; score: number };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

export function registerRenameRoutes(app: FastifyInstance, registry: ProviderRegistry, config: Config): void {
  app.post<{ Body: { files: string[]; provider?: string } }>(
    '/api/rename/plan',
    {
      schema: {
        body: {
          type: 'object',
          required: ['files'],
          properties: {
            files: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'string', minLength: 1, maxLength: 2048 } },
            provider: { type: 'string', enum: ['auto', ...PROVIDER_IDS] },
          },
        },
      },
    },
    async (request) => {
      const requested = request.body.provider ?? 'auto';
      const cache: SearchCache = new Map();

      const items = await mapLimit(request.body.files, CONCURRENCY, async (source): Promise<PlanItem> => {
        const outcome = await matchFilename(registry, path.posix.basename(source), requested, request.log, cache);
        if (outcome.error) return { source, status: 'error', message: outcome.error.message };
        const best = outcome.matches[0];
        if (!best) return { source, status: 'no-match', message: 'Aucune correspondance trouvée.' };

        const { parsed } = outcome;
        const match = {
          provider: best.provider,
          id: best.id,
          title: best.title,
          ...(best.year !== undefined ? { year: best.year } : {}),
          score: best.score,
        };
        const isEpisode = best.type === 'series';
        if (isEpisode && parsed.episodes.length === 0) {
          return { source, status: 'no-match', match, message: "Série trouvée mais aucun numéro d'épisode dans le nom." };
        }
        try {
          const destination = buildDestination(isEpisode ? config.episodeFormat : config.movieFormat, {
            kind: isEpisode ? 'episode' : 'movie',
            title: best.title,
            year: best.year ?? parsed.year,
            season: parsed.season,
            episodes: parsed.episodes,
            episodeTitle: outcome.episodes.map((e) => e.title).filter(Boolean).join(' & ') || undefined,
            extension: path.posix.extname(source),
          });
          return { source, status: best.score >= REVIEW_THRESHOLD ? 'ready' : 'review', destination, match };
        } catch (err) {
          return { source, status: 'error', match, message: (err as Error).message };
        }
      });

      // Détection des conflits, dans l'ordre : fichier déjà présent ou destination déjà prise dans ce lot.
      const taken = new Set<string>();
      for (const item of items) {
        if (!item.destination) continue;
        if (item.destination === item.source) {
          item.status = 'unchanged';
          taken.add(item.destination.toLowerCase());
          continue;
        }
        const key = item.destination.toLowerCase();
        let exists = false;
        try {
          exists = await pathExists(await resolveNewPath(config.mediaRoot, item.destination));
        } catch (err) {
          if (err instanceof LibraryPathError) {
            item.status = 'error';
            item.message = err.message;
            continue;
          }
          throw err;
        }
        if (exists || taken.has(key)) {
          item.status = 'conflict';
          item.message = exists ? 'Un fichier existe déjà à cette destination.' : 'Même destination qu’un autre fichier du lot.';
        } else {
          taken.add(key);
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
      const results = await applyRenames(config.mediaRoot, request.body.operations);
      const done = results.filter((r) => r.status === 'renamed');
      request.log.info({ renamed: done.length, total: results.length }, 'Renommage appliqué');
      return { results };
    },
  );
}
