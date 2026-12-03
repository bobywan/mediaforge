import type { MediaKind } from '../core/types.js';
import { HttpError, fetchJson } from '../utils/http.js';
import type { Limiter } from '../utils/rateLimit.js';
import {
  yearOf,
  type EpisodeDetails,
  type MediaMatch,
  type MetadataProvider,
  type SearchQuery,
} from './provider.js';

export interface TvmazeOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  limiter?: Limiter;
}

interface TvmazeShow {
  id: number;
  name: string;
  premiered?: string | null;
  summary?: string | null;
  image?: { medium?: string } | null;
}

interface TvmazeEpisode {
  season: number;
  number: number;
  name?: string;
  airdate?: string;
}

export class TvmazeProvider implements MetadataProvider {
  readonly id = 'tvmaze' as const;
  readonly label = 'TVmaze';
  private readonly baseUrl: string;

  constructor(private readonly options: TvmazeOptions = {}) {
    this.baseUrl = options.baseUrl ?? 'https://api.tvmaze.com';
  }

  /** TVmaze est gratuit et ne demande aucune clé. */
  isConfigured(): boolean {
    return true;
  }

  supports(kind: MediaKind): boolean {
    return kind !== 'movie';
  }

  async search(query: SearchQuery): Promise<MediaMatch[]> {
    const url = `${this.baseUrl}/search/shows?q=${encodeURIComponent(query.title)}`;
    const data = await this.fetch<{ score: number; show: TvmazeShow }[]>(url);
    const matches = data.map(({ show }) => this.toMatch(show));
    if (!query.year) return matches;
    const sameYear = matches.filter((m) => m.year === query.year);
    return sameYear.length > 0 ? sameYear : matches;
  }

  async getById(id: string, type: 'movie' | 'series'): Promise<MediaMatch | null> {
    if (type === 'movie' || !/^\d+$/.test(id)) return null; // TVmaze n'a que des séries ; l'id entre dans le chemin de la requête
    try {
      return this.toMatch(await this.fetch<TvmazeShow>(`${this.baseUrl}/shows/${id}`));
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  async getEpisode(seriesId: string, season: number, episode: number): Promise<EpisodeDetails | null> {
    const url = `${this.baseUrl}/shows/${seriesId}/episodebynumber?season=${season}&number=${episode}`;
    try {
      const data = await this.fetch<TvmazeEpisode>(url);
      const details: EpisodeDetails = { season: data.season, episode: data.number };
      if (data.name) details.title = data.name;
      if (data.airdate) details.airDate = data.airdate;
      return details;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  private toMatch(show: TvmazeShow): MediaMatch {
    const match: MediaMatch = {
      provider: 'tvmaze',
      id: String(show.id),
      title: show.name,
      type: 'series',
    };
    const year = yearOf(show.premiered);
    if (year) match.year = year;
    if (show.summary) match.overview = show.summary.replace(/<[^>]+>/g, '').trim();
    if (show.image?.medium) match.posterUrl = show.image.medium;
    return match;
  }

  private fetch<T>(url: string): Promise<T> {
    const { fetch, limiter } = this.options;
    return fetchJson<T>(url, { ...(fetch && { fetch }), ...(limiter && { limiter }) });
  }
}
