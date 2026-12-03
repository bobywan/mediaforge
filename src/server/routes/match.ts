import type { FastifyInstance } from 'fastify';
import type { ProviderId } from '../../api/provider.js';
import type { ProviderRegistry } from '../../api/registry.js';
import { parseProviderUrl } from '../../api/providerUrl.js';
import { matchFilename } from '../matchService.js';

export const PROVIDER_IDS: ProviderId[] = ['tmdb', 'tvmaze'];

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
  // Association par lien : l'utilisateur colle l'adresse d'une fiche TMDb ou TVmaze ; on n'en tire que l'id (voir parseProviderUrl)
  // et on interroge le fournisseur par son API. Même forme qu'un élément de `matches` de /api/match.
  app.post<{ Body: { url: string } }>(
    '/api/match/lookup',
    { schema: { body: { type: 'object', required: ['url'], properties: { url: { type: 'string', minLength: 1, maxLength: 2048 } } } } },
    async (request, reply) => {
      const ref = parseProviderUrl(request.body.url);
      if (!ref) return reply.code(400).send({ error: 'Lien non reconnu : colle une adresse de fiche TMDb (film ou série) ou TVmaze.' });
      const provider = registry.get(ref.provider);
      const label = provider?.label ?? ref.provider;
      if (!provider?.isConfigured() || !provider.getById) {
        return reply.code(400).send({ error: `Le fournisseur ${label} n'est pas configuré ou ne permet pas la lecture par lien.` });
      }
      try {
        const match = await provider.getById(ref.id, ref.type);
        registry.record(ref.provider);
        if (!match) return reply.code(404).send({ error: `Fiche introuvable chez ${label}.` });
        return { match };
      } catch (err) {
        registry.record(ref.provider, err);
        request.log.warn({ err, provider: ref.provider }, 'Lecture de fiche par lien en échec');
        return reply.code(502).send({ error: `Le fournisseur ${label} a échoué.` });
      }
    },
  );
}
