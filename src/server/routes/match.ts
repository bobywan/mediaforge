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
