import { HttpError, fetchJson } from '../utils/http.js';
import type { Limiter } from '../utils/rateLimit.js';
import {
  ProviderNotConfiguredError,
  yearOf,
  type EpisodeDetails,
  type MediaMatch,
  type MetadataProvider,
  type SearchQuery,
} from './provider.js';

export interface TmdbOptions {
  /** Clé API v3 (envoyée en paramètre `api_key`). */
  apiKey?: string | undefined;
  /** Jeton d'accès en lecture v4 (envoyé en Bearer). Prioritaire sur la clé v3. */
  readToken?: string | undefined;
  language?: string | undefined;
  baseUrl?: string;
  fetch?: typeof fetch;
  limiter?: Limiter;
}

interface TmdbResult {
  id: number;
  media_type?: string;
  title?: string;
  original_title?: string;
  release_date?: string;
  name?: string;
  original_name?: string;
  original_language?: string;
  first_air_date?: string;
  overview?: string;
  poster_path?: string | null;
}

interface TmdbEpisode {
  season_number: number;
  episode_number: number;
  name?: string;
  air_date?: string | null;
}

const IMAGE_BASE = 'https://image.tmdb.org/t/p/w342';

export class TmdbProvider implements MetadataProvider {
  readonly id = 'tmdb' as const;
  readonly label = 'TMDb';
  private readonly baseUrl: string;

  constructor(private readonly options: TmdbOptions = {}) {
    this.baseUrl = options.baseUrl ?? 'https://api.themoviedb.org/3';
  }

  isConfigured(): boolean {
    return Boolean(this.options.readToken || this.options.apiKey);
  }

  /** TMDb couvre films et séries (animes inclus). */
  supports(): boolean {
    return true;
  }

  async search(query: SearchQuery): Promise<MediaMatch[]> {
    const params: Record<string, string> = { query: query.title };
    let path = '/search/multi';
    if (query.kind === 'movie') {
      path = '/search/movie';
      if (query.year) params.year = String(query.year);
    } else if (query.kind === 'episode' || query.kind === 'anime') {
      path = '/search/tv';
      if (query.year) params.first_air_date_year = String(query.year);
    }

    const data = await this.get<{ results: TmdbResult[] }>(path, params);
    const fallback = path === '/search/movie' ? 'movie' : path === '/search/tv' ? 'tv' : undefined;
    return data.results
      .map((r) => this.toMatch(r, r.media_type ?? fallback))
      .filter((m): m is MediaMatch => m !== null);
  }

  async getById(id: string, type: 'movie' | 'series'): Promise<MediaMatch | null> {
    if (!/^\d+$/.test(id)) return null; // l'id entre dans le chemin de la requête
    const mediaType = type === 'movie' ? 'movie' : 'tv';
    try {
      return this.toMatch(await this.get<TmdbResult>(`/${mediaType}/${id}`), mediaType);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  async getEpisode(seriesId: string, season: number, episode: number): Promise<EpisodeDetails | null> {
    try {
      const data = await this.get<TmdbEpisode>(`/tv/${seriesId}/season/${season}/episode/${episode}`);
      const details: EpisodeDetails = { season: data.season_number, episode: data.episode_number };
      if (data.name) details.title = data.name;
      if (data.air_date) details.airDate = data.air_date;
      return details;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  async getSeason(seriesId: string, season: number): Promise<EpisodeDetails[]> {
    try {
      const data = await this.get<{ episodes?: TmdbEpisode[] }>(`/tv/${seriesId}/season/${season}`);
      return (data.episodes ?? []).map((e) => ({
        season: e.season_number,
        episode: e.episode_number,
        ...(e.name && { title: e.name }),
        ...(e.air_date && { airDate: e.air_date }),
      }));
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return [];
      throw err;
    }
  }

  private toMatch(r: TmdbResult, mediaType: string | undefined): MediaMatch | null {
    if (mediaType !== 'movie' && mediaType !== 'tv') return null;
    const isMovie = mediaType === 'movie';
    const title = isMovie ? r.title : r.name;
    if (!title) return null;
    const match: MediaMatch = {
      provider: 'tmdb',
      id: String(r.id),
      title,
      type: isMovie ? 'movie' : 'series',
    };
    const original = isMovie ? r.original_title : r.original_name;
    const year = yearOf(isMovie ? r.release_date : r.first_air_date);
    if (original) match.originalTitle = original;
    if (r.original_language) match.originalLanguage = r.original_language.toLowerCase();
    if (year) match.year = year;
    if (r.overview) match.overview = r.overview;
    if (r.poster_path) match.posterUrl = IMAGE_BASE + r.poster_path;
    return match;
  }

  private async get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const { readToken, apiKey, language } = this.options;
    if (!readToken && !apiKey) throw new ProviderNotConfiguredError(this.label);

    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (language) url.searchParams.set('language', language);
    const headers: Record<string, string> = {};
    if (readToken) headers.authorization = `Bearer ${readToken}`;
    else if (apiKey) url.searchParams.set('api_key', apiKey);

    const { fetch, limiter } = this.options;
    return fetchJson<T>(url.toString(), { headers, ...(fetch && { fetch }), ...(limiter && { limiter }) });
  }
}
