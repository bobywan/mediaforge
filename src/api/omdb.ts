import type { MediaKind } from '../core/types.js';
import { NotImplementedError, type MediaMatch, type MetadataProvider } from './provider.js';

export interface OmdbOptions {
  apiKey?: string | undefined;
}

/** Stub : adaptateur OMDb (https://www.omdbapi.com/) à compléter. */
export class OmdbProvider implements MetadataProvider {
  readonly id = 'omdb' as const;
  readonly label = 'OMDb';

  constructor(readonly options: OmdbOptions = {}) {}

  isConfigured(): boolean {
    return false;
  }

  supports(kind: MediaKind): boolean {
    return kind === 'movie' || kind === 'episode' || kind === 'unknown';
  }

  search(): Promise<MediaMatch[]> {
    return Promise.reject(new NotImplementedError(this.label));
  }
}
