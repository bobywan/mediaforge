import { describe, expect, it } from 'vitest';
import { buildDestination, DEFAULT_EPISODE_FORMAT, DEFAULT_MOVIE_FORMAT, truncateBytes } from '../src/core/namer.js';

const bytes = (s: string): number => Buffer.byteLength(s);
const movie = (title: string, extension = '.mkv', part?: number) =>
  buildDestination(DEFAULT_MOVIE_FORMAT, { kind: 'movie', title, extension, part });

describe('longueur des noms (octets UTF-8)', () => {
  it('truncateBytes ne casse pas un caractère multi-octets ni un emoji', () => {
    expect(truncateBytes('日本語', 7)).toBe('日本');
    expect(truncateBytes('ab😀cd', 5)).toBe('ab');
    expect(bytes(truncateBytes('é'.repeat(300), 100))).toBeLessThanOrEqual(100);
  });

  it('truncateBytes retire les points et espaces laissés en fin par la coupe', () => {
    expect(truncateBytes('abc. . def', 5)).toBe('abc');
  });

  it('un titre japonais très long reste sous 255 octets par segment, extension comprise', () => {
    const out = movie('日本語のとても長いタイトル'.repeat(30), '.mkv', 2);
    for (const seg of out.split('/')) expect(bytes(seg)).toBeLessThanOrEqual(255);
    expect(out.endsWith(' - cd2.mkv')).toBe(true);
  });

  it('un titre latin long garde son extension et ne dépasse pas la limite', () => {
    const out = movie('A'.repeat(400));
    expect(out.endsWith('.mkv')).toBe(true);
    expect(bytes(out.split('/')[1]!)).toBeLessThanOrEqual(255);
  });

  it("un nom coupé ne finit pas par un espace ou un point avant l'extension", () => {
    const out = movie(`${'a'.repeat(238)} ${'b'.repeat(100)}`);
    expect(out).not.toMatch(/[. ]\.mkv$/);
  });

  it("les dossiers d'un épisode sont aussi bornés", () => {
    const out = buildDestination(DEFAULT_EPISODE_FORMAT, {
      kind: 'episode',
      title: '長'.repeat(200),
      season: 1,
      episodes: [1],
      episodeTitle: '題'.repeat(200),
      extension: '.mkv',
    });
    for (const seg of out.split('/')) expect(bytes(seg)).toBeLessThanOrEqual(255);
  });

  it("un nom court n'est pas modifié", () => {
    expect(movie('Heat')).toBe('Films/Heat.mkv');
  });
});

describe('noms réservés Windows', () => {
  it.each(['Con', 'NUL', 'aux', 'Prn', 'COM1', 'lpt9'])('%s reçoit un _ comme nom de fichier', (t) => {
    expect(movie(t, '.mkv')).toBe(`Films/${t}_.mkv`);
  });

  it('un nom qui contient seulement le mot réservé est laissé tel quel', () => {
    expect(movie('Con Air')).toBe('Films/Con Air.mkv');
    expect(movie('Console')).toBe('Films/Console.mkv');
    expect(movie('COM10')).toBe('Films/COM10.mkv');
  });

  it('un dossier réservé est protégé aussi', () => {
    const out = buildDestination(DEFAULT_EPISODE_FORMAT, { kind: 'episode', title: 'Nul', season: 1, episodes: [1], extension: '.mkv' });
    expect(out.split('/')[1]).toBe('Nul_');
  });
});
