import type { MediaKind } from '../core/types.js';

export type ProviderId = 'tmdb' | 'tvmaze' | 'anidb' | 'omdb';

export interface SearchQuery {
  title: string;
  year?: number;
  kind: MediaKind;
}

export interface MediaMatch {
  provider: ProviderId;
  id: string;
  title: string;
  originalTitle?: string;
  year?: number;
  /** `movie` pour un film, `series` pour une série ou un anime. */
  type: 'movie' | 'series';
  overview?: string;
  posterUrl?: string;
}

export interface EpisodeDetails {
  season: number;
  episode: number;
  title?: string;
  airDate?: string;
}

export interface MetadataProvider {
  readonly id: ProviderId;
  readonly label: string;
  /** Vrai si les clés nécessaires sont présentes. */
  isConfigured(): boolean;
  supports(kind: MediaKind): boolean;
  search(query: SearchQuery): Promise<MediaMatch[]>;
  getEpisode?(seriesId: string, season: number, episode: number): Promise<EpisodeDetails | null>;
}

export class NotImplementedError extends Error {
  constructor(provider: string) {
    super(`Le fournisseur ${provider} n'est pas encore implémenté.`);
    this.name = 'NotImplementedError';
  }
}

export class ProviderNotConfiguredError extends Error {
  constructor(provider: string) {
    super(`Le fournisseur ${provider} n'est pas configuré (clé API manquante).`);
    this.name = 'ProviderNotConfiguredError';
  }
}

export function yearOf(date: string | null | undefined): number | undefined {
  const y = date ? Number(date.slice(0, 4)) : NaN;
  return Number.isFinite(y) && y > 0 ? y : undefined;
}
