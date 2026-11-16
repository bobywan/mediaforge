import type { DatabaseSync } from 'node:sqlite';
import type { MediaKind } from '../core/types.js';
import { HttpError, fetchJson } from '../utils/http.js';
import type { Limiter } from '../utils/rateLimit.js';
import { DailyQuota } from './quota.js';
import { ProviderNotConfiguredError, yearOf, type MediaMatch, type MetadataProvider, type SearchQuery } from './provider.js';

export interface OmdbOptions {
  apiKey?: string | undefined;
  /** Requêtes réelles par jour UTC (le palier gratuit d'OMDb donne 1000). */
  dailyLimit?: number;
  /** Base SQLite où persister le compteur ; sans elle, il reste en mémoire. */
  db?: DatabaseSync | undefined;
  baseUrl?: string;
  fetch?: typeof fetch;
  limiter?: Limiter;
  now?: () => number;
}

interface OmdbResponse {
  Response: 'True' | 'False';
  Error?: string;
  Search?: { Title: string; Year?: string; imdbID: string; Type: string; Poster?: string }[];
}

const LIMIT_RE = /request limit/i;

/** shortcut: recherche seule (`s=`), pas de getEpisode : chaque détail coûterait du quota ; ajouter `i=…&Season=…&Episode=…` si besoin. */
export class OmdbProvider implements MetadataProvider {
  readonly id = 'omdb' as const;
  readonly label = 'OMDb';
  readonly quota: DailyQuota;
  private readonly baseUrl: string;

  constructor(private readonly options: OmdbOptions = {}) {
    this.baseUrl = options.baseUrl ?? 'https://www.omdbapi.com/';
    this.quota = new DailyQuota('OMDb', options.dailyLimit ?? 1000, options.db, options.now);
  }

  /** Faux tant que la clé manque ou que le quota du jour est épuisé (le mode auto passe alors aux autres). */
  isConfigured(): boolean {
    return Boolean(this.options.apiKey) && !this.quota.exhausted();
  }

  supports(kind: MediaKind): boolean {
    return kind === 'movie' || kind === 'episode' || kind === 'unknown';
  }

  async search(query: SearchQuery): Promise<MediaMatch[]> {
    const { apiKey, fetch, limiter } = this.options;
    if (!apiKey) throw new ProviderNotConfiguredError(this.label);
    const params = new URLSearchParams({ apikey: apiKey, s: query.title });
    if (query.kind === 'movie') params.set('type', 'movie');
    else if (query.kind === 'episode') params.set('type', 'series');
    if (query.year) params.set('y', String(query.year));

    const day = this.quota.consume();
    let data: OmdbResponse;
    try {
      // retries: 0 : chaque tentative est une requête réelle décomptée du quota.
      data = await fetchJson<OmdbResponse>(`${this.baseUrl}?${params}`, {
        retries: 0,
        ...(fetch && { fetch }),
        ...(limiter && { limiter }),
      });
    } catch (err) {
      // OMDb répond « Request limit reached! » en HTTP 401 : on lit le corps pour ne pas le confondre avec une clé invalide.
      if (err instanceof HttpError && err.status === 401 && LIMIT_RE.test(err.body)) throw this.quota.exhaust(day);
      throw err;
    }

    if (data.Response === 'False') {
      const message = data.Error ?? 'réponse invalide';
      if (LIMIT_RE.test(message)) throw this.quota.exhaust(day);
      if (/not found|too many results/i.test(message)) return [];
      throw new Error(`OMDb : ${message}`);
    }
    return (data.Search ?? []).flatMap((r) => {
      if (r.Type !== 'movie' && r.Type !== 'series') return [];
      const match: MediaMatch = {
        provider: 'omdb',
        id: r.imdbID,
        title: r.Title,
        type: r.Type,
      };
      const year = yearOf(r.Year);
      if (year) match.year = year;
      if (r.Poster && r.Poster !== 'N/A') match.posterUrl = r.Poster;
      return [match];
    });
  }
}
