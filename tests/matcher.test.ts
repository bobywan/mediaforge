import { describe, expect, it } from 'vitest';
import type { MediaMatch } from '../src/api/provider.js';
import { normalizeTitle, rankMatches, titleSimilarity } from '../src/core/matcher.js';

const m = (over: Partial<MediaMatch>): MediaMatch => ({
  provider: 'tmdb',
  id: '1',
  title: 'X',
  type: 'movie',
  ...over,
});

describe('matcher', () => {
  it('normalise accents, ponctuation et casse', () => {
    expect(normalizeTitle('Amélie  Poulain!')).toBe('amelie poulain');
    expect(normalizeTitle('Tom & Jerry')).toBe('tom and jerry');
  });

  it('similarité : 1 si identique, faible si différent', () => {
    expect(titleSimilarity('The Matrix', 'the matrix')).toBe(1);
    expect(titleSimilarity('The Matrix', 'Finding Nemo')).toBeLessThan(0.3);
    expect(titleSimilarity('', 'x')).toBe(0);
  });

  it("classe d'abord le titre exact avec la bonne année", () => {
    const ranked = rankMatches({ title: 'Blade Runner', year: 1982, kind: 'movie' }, [
      m({ id: 'a', title: 'Blade Runner 2049', year: 2017 }),
      m({ id: 'b', title: 'Blade Runner', year: 1982 }),
    ]);
    expect(ranked[0]?.id).toBe('b');
    expect(ranked[0]?.score).toBe(1);
  });

  it('pénalise un film quand on cherche une série', () => {
    const ranked = rankMatches({ title: 'Lost', kind: 'episode' }, [
      m({ id: 'film', title: 'Lost', type: 'movie' }),
      m({ id: 'serie', title: 'Lost', type: 'series' }),
    ]);
    expect(ranked[0]?.id).toBe('serie');
  });

  it('utilise le titre original', () => {
    const ranked = rankMatches({ title: 'Spirited Away', kind: 'movie' }, [
      m({ title: 'Le Voyage de Chihiro', originalTitle: 'Spirited Away' }),
    ]);
    expect(ranked[0]?.score).toBe(1);
  });
});
