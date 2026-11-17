import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseFilename } from '../src/core/parser/parseFilename.js';

interface Expected {
  kind: string;
  title: string;
  year?: number;
  season?: number;
  episodes: number[];
  part?: number;
}
interface Case extends Expected {
  input: string;
}
interface Known {
  input: string;
  expected: Expected;
  note: string;
}

// Procédure d'ajout d'un cas : en-tête (`_how_to_add`) de tests/corpus/corpus.json.
const corpus = JSON.parse(readFileSync(new URL('./corpus/corpus.json', import.meta.url), 'utf8')) as {
  cases: Case[];
  knownIssues: Known[];
};

const view = (input: string) => {
  const r = parseFilename(input);
  return {
    kind: r.kind,
    title: r.title,
    ...(r.year !== undefined && { year: r.year }),
    ...(r.season !== undefined && { season: r.season }),
    episodes: r.episodes,
    ...(r.part !== undefined && { part: r.part }),
  };
};

describe('corpus du parseur', () => {
  it.each(corpus.cases.map((c) => [c.input, c] as const))('%s', (_name, { input, ...expected }) => {
    expect(view(input)).toEqual(expected);
  });

  it('inputs uniques', () => {
    const all = [...corpus.cases, ...corpus.knownIssues].map((c) => c.input);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('corpus : problèmes connus (le test échoue quand le bug est corrigé : déplacer vers `cases`)', () => {
  it.each(corpus.knownIssues.map((k) => [k.input, k] as const))('%s', (_name, { input, expected }) => {
    expect(view(input)).not.toEqual(expected);
  });
});
