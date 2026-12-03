import type { MediaKind } from '../core/types.js';

export type ProviderId = 'tmdb' | 'tvmaze';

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
  /** Langue originale (ISO 639-1, minuscules) ; absente si le fournisseur ne la donne pas. */
  originalLanguage?: string;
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
  /** Fiche exacte d'un film ou d'une série par son identifiant (lien collé par l'utilisateur) ; `null` si introuvable. */
  getById?(id: string, type: 'movie' | 'series'): Promise<MediaMatch | null>;
  getEpisode?(seriesId: string, season: number, episode: number): Promise<EpisodeDetails | null>;
  /** Tous les épisodes d'une saison : sert à retrouver par date un épisode que ce fournisseur numérote autrement. */
  getSeason?(seriesId: string, season: number): Promise<EpisodeDetails[]>;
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
