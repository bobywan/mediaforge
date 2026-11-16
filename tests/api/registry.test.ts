import { describe, expect, it } from 'vitest';
import { createRegistry } from '../../src/api/registry.js';

describe('ProviderRegistry', () => {
  it('ignore les fournisseurs non configurés en mode auto', () => {
    const registry = createRegistry({});
    expect(registry.forKind('episode').map((p) => p.id)).toEqual(['tvmaze']);
    expect(registry.forKind('movie')).toEqual([]);
  });

  it('ajoute TMDb dès qu\'une clé est fournie', () => {
    const registry = createRegistry({ tmdbApiKey: 'KEY' });
    expect(registry.forKind('movie').map((p) => p.id)).toEqual(['tmdb']);
    expect(registry.forKind('episode').map((p) => p.id)).toEqual(['tvmaze', 'tmdb']);
  });

  it('expose les quatre fournisseurs', () => {
    expect(createRegistry().providers.map((p) => p.id)).toEqual(['tmdb', 'tvmaze', 'anidb', 'omdb']);
  });
});
