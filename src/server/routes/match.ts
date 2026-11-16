import type { FastifyInstance } from 'fastify';
import type { EpisodeDetails, ProviderId } from '../../api/provider.js';
import type { ProviderRegistry } from '../../api/registry.js';
import { rankMatches } from '../../core/matcher.js';
import { parseFilename } from '../../core/parser/parseFilename.js';

const PROVIDER_IDS: ProviderId[] = ['tmdb', 'tvmaze', 'anidb', 'omdb'];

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
      const parsed = parseFilename(request.body.filename);
      const requested = request.body.provider ?? 'auto';
      const query = { title: parsed.title, kind: parsed.kind, ...(parsed.year ? { year: parsed.year } : {}) };

      if (!parsed.title) {
        return { parsed, provider: null, matches: [], episodes: [] };
      }

      let providerId: ProviderId | null;
      let raw;
      if (requested === 'auto') {
        ({ provider: providerId, matches: raw } = await registry.searchAutoDetailed(query));
      } else {
        const provider = registry.get(requested as ProviderId);
        if (!provider || !provider.isConfigured()) {
          return reply.code(400).send({ error: `Fournisseur « ${requested} » indisponible ou non configuré.` });
        }
        try {
          raw = await provider.search(query);
        } catch (err) {
          request.log.warn({ err, provider: requested }, 'Recherche en erreur');
          return reply.code(502).send({ error: `Le fournisseur « ${requested} » a échoué.` });
        }
        providerId = provider.id;
      }

      const matches = rankMatches(query, raw);
      const best = matches[0];

      // Détail des épisodes pour la meilleure correspondance d'une série.
      const episodes: EpisodeDetails[] = [];
      const provider = providerId ? registry.get(providerId) : undefined;
      if (best && best.type === 'series' && parsed.season !== undefined && provider?.getEpisode) {
        for (const ep of parsed.episodes) {
          try {
            const details = await provider.getEpisode(best.id, parsed.season, ep);
            if (details) episodes.push(details);
          } catch (err) {
            request.log.warn({ err, episode: ep }, 'Détail d’épisode indisponible');
          }
        }
      }

      return { parsed, provider: providerId, matches, episodes };
    },
  );
}
