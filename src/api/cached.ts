import type { MediaKind } from '../core/types.js';
import type { ApiCache } from './cache.js';
import type { EpisodeDetails, MediaMatch, MetadataProvider, ProviderId, SearchQuery } from './provider.js';

const DAY_MS = 24 * 3600_000;
const TTL_MS = 30 * DAY_MS;
const EMPTY_TTL_MS = DAY_MS;

/** Décorateur : met en cache `search`, `getById` et `getEpisode` d'un fournisseur (jamais les erreurs). */
export class CachedProvider implements MetadataProvider {
  readonly id: ProviderId;
  readonly label: string;
  getById?: (id: string, type: 'movie' | 'series') => Promise<MediaMatch | null>;
  getEpisode?: (seriesId: string, season: number, episode: number) => Promise<EpisodeDetails | null>;
  getSeason?: (seriesId: string, season: number) => Promise<EpisodeDetails[]>;
  private readonly inflight = new Map<string, Promise<unknown>>();

  /** `variant` entre dans la clé quand un réglage change les réponses (ex. la langue TMDb). */
  constructor(
    private readonly inner: MetadataProvider,
    private readonly cache: ApiCache,
    private readonly variant = '',
  ) {
    this.id = inner.id;
    this.label = inner.label;
    if (inner.getById) {
      const getById = inner.getById.bind(inner);
      this.getById = (id, type) => this.cached(['id', type, id], () => getById(id, type));
    }
    if (inner.getEpisode) {
      const getEpisode = inner.getEpisode.bind(inner);
      this.getEpisode = (seriesId, season, episode) =>
        this.cached(['episode', seriesId, season, episode], () => getEpisode(seriesId, season, episode));
    }
    if (inner.getSeason) {
      const getSeason = inner.getSeason.bind(inner);
      this.getSeason = (seriesId, season) => this.cached(['season', seriesId, season], () => getSeason(seriesId, season));
    }
  }

  isConfigured(): boolean {
    return this.inner.isConfigured();
  }

  supports(kind: MediaKind): boolean {
    return this.inner.supports(kind);
  }

  search(query: SearchQuery): Promise<MediaMatch[]> {
    return this.cached(['search', query.title.trim().toLowerCase(), query.year ?? null, query.kind], () =>
      this.inner.search(query),
    );
  }

  private cached<T>(parts: unknown[], load: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([this.id, this.variant, ...parts]);
    let hit: string | undefined;
    try {
      hit = this.cache.get(key);
    } catch {
      // Lecture impossible : on traite comme un échec de cache et on interroge le fournisseur.
    }
    if (hit !== undefined) return Promise.resolve(JSON.parse(hit) as T);

    const pending = this.inflight.get(key) as Promise<T> | undefined;
    if (pending) return pending;

    const run = load()
      .then((value) => {
        const empty = value === null || (Array.isArray(value) && value.length === 0);
        try {
          this.cache.set(key, JSON.stringify(value), empty ? EMPTY_TTL_MS : TTL_MS);
        } catch {
          // Le cache est un confort : un disque plein ne doit pas faire échouer la recherche.
        }
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, run);
    return run;
  }
}
