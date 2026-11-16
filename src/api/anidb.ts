import type { MediaKind } from '../core/types.js';
import { NotImplementedError, type MediaMatch, type MetadataProvider } from './provider.js';

export interface AnidbOptions {
  /** Nom du client HTTP enregistré sur anidb.net. */
  client?: string | undefined;
  clientVersion?: string | undefined;
}

/**
 * Stub : l'API HTTP d'AniDB exige un client enregistré et impose un fort rate limit
 * (et un cache local). À implémenter plus tard, éventuellement via le dump de titres.
 */
export class AnidbProvider implements MetadataProvider {
  readonly id = 'anidb' as const;
  readonly label = 'AniDB';

  constructor(readonly options: AnidbOptions = {}) {}

  isConfigured(): boolean {
    return false;
  }

  supports(kind: MediaKind): boolean {
    return kind === 'anime';
  }

  search(): Promise<MediaMatch[]> {
    return Promise.reject(new NotImplementedError(this.label));
  }
}
