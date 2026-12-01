import type { FastifyInstance } from 'fastify';
import type { ProviderId } from '../../api/provider.js';
import type { ProviderRegistry } from '../../api/registry.js';
import { matchFilename } from '../matchService.js';

export const PROVIDER_IDS: ProviderId[] = ['tmdb', 'tvmaze', 'anidb', 'omdb'];

interface MatchBody {
  filename: string;
  /** `auto` (défaut) ou l'identifiant d'un fournisseur. */
  provider?: string;
}

export function registerMatchRoutes(app: FastifyInstance, registry: ProviderRegistry): void {
  // Affiche d'une association connue (fournisseur + id) : les fournisseurs n'ont pas de lecture par id, on cherche par titre
  // et on ne garde que le résultat de même id (jamais l'affiche d'un homonyme). Les recherches passent par le cache SQLite.
  app.get<{ Querystring: { provider: ProviderId; id: string; title: string; year?: number; type?: 'movie' | 'series' } }>(
    '/api/poster',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['provider', 'id', 'title'],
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
    async (request) => {
      const { provider: pid, id, title, year, type } = request.query;
      const provider = registry.get(pid);
      if (!provider?.isConfigured()) return { url: null };
      const kinds = type === 'movie' ? ['movie' as const] : type === 'series' ? ['episode' as const, 'anime' as const] : (['movie', 'episode', 'anime'] as const);
      for (const kind of kinds.filter((k) => provider.supports(k))) {
        try {
          const found = (await provider.search({ title, kind, ...(year ? { year } : {}) })).find((m) => m.id === id);
          if (found) return { url: found.posterUrl ?? null };
        } catch (err) {
          request.log.warn({ err, provider: pid }, 'Affiche introuvable');
          return { url: null };
        }
      }
      return { url: null };
    },
  );

  app.post<{ Body: MatchBody }>(
    '/api/match',
    {
      schema: {
        body: {
          type: 'object',
          required: ['filename'],
          properties: {
            filename: { type: 'string', minLength: 1, maxLength: 1024 },
            provider: { type: 'string', enum: ['auto', ...PROVIDER_IDS] },
          },
        },
      },
    },
    async (request, reply) => {
      const { error, ...outcome } = await matchFilename(
        registry,
        request.body.filename,
        request.body.provider ?? 'auto',
        request.log,
      );
      if (error) return reply.code(error.status).send({ error: error.message });
      return outcome;
    },
  );
}
