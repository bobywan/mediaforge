import type { MediaMatch, SearchQuery } from '../api/provider.js';

export interface ScoredMatch extends MediaMatch {
  /** Confiance entre 0 et 1. */
  score: number;
}

/** Minuscules, sans accents ni ponctuation, espaces simples. */
export function normalizeTitle(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function bigrams(s: string): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/** Similarité de Dice sur les bigrammes, entre 0 et 1. */
export function titleSimilarity(a: string, b: string): number {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const bx = bigrams(x);
  const by = bigrams(y);
  let common = 0;
  for (const [g, n] of bx) common += Math.min(n, by.get(g) ?? 0);
  return (2 * common) / (x.length - 1 + (y.length - 1));
}

export function scoreMatch(query: SearchQuery, match: MediaMatch): number {
  const names = [match.title, match.originalTitle].filter((n): n is string => !!n);
  let score = Math.max(0, ...names.map((n) => titleSimilarity(query.title, n)));

  if (query.year !== undefined && match.year !== undefined) {
    const diff = Math.abs(query.year - match.year);
    if (diff === 0) score += 0.15;
    else if (diff > 1) score -= 0.2;
  }

  const wantsSeries = query.kind === 'episode' || query.kind === 'anime';
  if ((wantsSeries && match.type === 'movie') || (query.kind === 'movie' && match.type === 'series')) {
    score -= 0.2;
  }
  return Math.min(1, Math.max(0, Number(score.toFixed(3))));
}

/** Trie les candidats du plus au moins probable (ordre d'origine conservé à score égal). */
export function rankMatches(query: SearchQuery, matches: MediaMatch[]): ScoredMatch[] {
  return matches
    .map((m, i) => ({ m, i, score: scoreMatch(query, m) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(({ m, score }) => ({ ...m, score }));
}
