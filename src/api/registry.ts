import type { MediaKind } from '../core/types.js';
import { createLimiter, MIN_INTERVAL_MS } from '../utils/rateLimit.js';
import { AnidbProvider } from './anidb.js';
import type { ApiCache } from './cache.js';
import { CachedProvider } from './cached.js';
import { OmdbProvider } from './omdb.js';
import type { MediaMatch, MetadataProvider, ProviderId, SearchQuery } from './provider.js';
import { TmdbProvider } from './tmdb.js';
import { TvmazeProvider } from './tvmaze.js';

/** Ordre de préférence du mode automatique, selon le type de média. */
export const AUTO_ORDER: Record<MediaKind, ProviderId[]> = {
  movie: ['tmdb', 'omdb'],
  episode: ['tmdb', 'tvmaze', 'omdb'], // TMDb d'abord : titres d'épisodes dans TMDB_LANGUAGE ; TVmaze est en anglais seulement
  anime: ['anidb', 'tmdb', 'tvmaze'],
  unknown: ['tmdb', 'tvmaze'],
};

export interface RegistryConfig {
  tmdbApiKey?: string | undefined;
  tmdbReadToken?: string | undefined;
  tmdbLanguage?: string | undefined;
  omdbApiKey?: string | undefined;
  omdbDailyLimit?: number | undefined;
  anidbClient?: string | undefined;
  anidbClientVersion?: string | undefined;
  /** Dossier de données (celui du cache SQLite) ; AniDB y stocke son dump de titres. */
  dataDir?: string | undefined;
}

/** Dernier état connu d'un fournisseur (en mémoire, remis à zéro au redémarrage). */
export interface ProviderHealth {
  lastError: string | null;
  lastErrorAt: number | null;
  lastOkAt: number | null;
}

export class ProviderRegistry {
  private readonly health = new Map<ProviderId, ProviderHealth>();

  constructor(
    readonly providers: MetadataProvider[],
    private readonly log?: { warn(obj: object, msg?: string): void },
  ) {}

  healthOf(id: ProviderId): ProviderHealth {
    return { lastError: null, lastErrorAt: null, lastOkAt: null, ...this.health.get(id) };
  }

  /**
   * Mémorise le résultat d'un appel de recherche (sans `err` : succès, même sans résultat). Un succès n'efface pas la dernière erreur.
   * ponytail: un succès servi par le cache SQLite compte aussi comme lastOkAt (le fournisseur n'a pas été contacté) ; à distinguer si ça trompe.
   */
  record(id: ProviderId, err?: unknown): void {
    const h = this.healthOf(id);
    if (err === undefined) h.lastOkAt = Date.now();
    else {
      h.lastError = err instanceof Error ? err.message : String(err);
      h.lastErrorAt = Date.now();
    }
    this.health.set(id, h);
  }

  get(id: ProviderId): MetadataProvider | undefined {
    return this.providers.find((p) => p.id === id);
  }

  /** Fournisseurs utilisables en mode automatique pour ce type de média, dans l'ordre. */
  forKind(kind: MediaKind): MetadataProvider[] {
    return AUTO_ORDER[kind]
      .map((id) => this.get(id))
      .filter((p): p is MetadataProvider => p !== undefined && p.isConfigured() && p.supports(kind));
  }

  /** Mode automatique : premier fournisseur qui répond avec des résultats. */
  async searchAuto(query: SearchQuery): Promise<MediaMatch[]> {
    return (await this.searchAutoDetailed(query)).matches;
  }

  /** Comme `searchAuto`, en indiquant quel fournisseur a répondu ; `failed` : aucun résultat et au moins une erreur. */
  async searchAutoDetailed(
    query: SearchQuery,
  ): Promise<{ provider: ProviderId | null; matches: MediaMatch[]; failed: boolean }> {
    let failed = false;
    for (const provider of this.forKind(query.kind)) {
      try {
        const matches = await provider.search(query);
        this.record(provider.id);
        if (matches.length > 0) return { provider: provider.id, matches, failed: false };
      } catch (err) {
        failed = true; // fournisseur en erreur : on passe au suivant, mais l'échec reste visible (log + /api/providers)
        this.record(provider.id, err);
        this.log?.warn({ err, provider: provider.id }, 'Fournisseur en erreur (mode auto)');
      }
    }
    return { provider: null, matches: [], failed };
  }
}

/** Sans `cache`, les fournisseurs ne sont pas enveloppés (tests, usage sans disque). */
export function createRegistry(config: RegistryConfig = {}, cache?: ApiCache, log?: ConstructorParameters<typeof ProviderRegistry>[1]): ProviderRegistry {
  const limiter = (id: ProviderId) => createLimiter(MIN_INTERVAL_MS[id]);
  const providers: MetadataProvider[] = [
    new TmdbProvider({
      apiKey: config.tmdbApiKey,
      readToken: config.tmdbReadToken,
      language: config.tmdbLanguage,
      limiter: limiter('tmdb'),
    }),
    new TvmazeProvider({ limiter: limiter('tvmaze') }),
    new AnidbProvider({ client: config.anidbClient, clientVersion: config.anidbClientVersion, dataDir: config.dataDir }),
    new OmdbProvider({
      apiKey: config.omdbApiKey,
      ...(config.omdbDailyLimit && { dailyLimit: config.omdbDailyLimit }),
      db: cache?.db,
      limiter: limiter('omdb'),
    }),
  ];
  return new ProviderRegistry(
    cache
      ? providers.map((p) => new CachedProvider(p, cache, p.id === 'tmdb' ? `${config.tmdbLanguage}+ol` : ''))
      : providers,
    log,
  );
}
