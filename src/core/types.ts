export type MediaKind = 'movie' | 'episode' | 'anime' | 'unknown';

export interface ParsedMedia {
  /** Valeur d'entrée telle que reçue (nom ou chemin). */
  raw: string;
  title: string;
  year?: number;
  season?: number;
  /** Numéro de disque/partie (CD1, disc2, part1) d'un média coupé en plusieurs fichiers. */
  part?: number;
  /** Numéros d'épisodes (plusieurs pour S01E01E02 ou S01E01-E03). Vide pour un film ou une saison entière. */
  episodes: number[];
  kind: MediaKind;
  resolution?: string;
  source?: string;
  videoCodec?: string;
  audioCodec?: string;
  releaseGroup?: string;
  crc?: string;
  /** Autres tags de release en minuscules (extended, proper, remastered…). */
  tags: string[];
  extension?: string;
}
