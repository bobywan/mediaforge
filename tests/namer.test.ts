import { describe, expect, it } from 'vitest';
import { buildDestination, DEFAULT_EPISODE_FORMAT, DEFAULT_MOVIE_FORMAT, sanitizeSegment } from '../src/core/namer.js';

describe('namer', () => {
  it('film avec année', () => {
    expect(buildDestination(DEFAULT_MOVIE_FORMAT, { kind: 'movie', title: 'Heat', year: 1995, extension: '.mkv' })).toBe(
      'Films/Heat (1995).mkv',
    );
  });

  it("film sans année : pas de parenthèses vides", () => {
    expect(buildDestination(DEFAULT_MOVIE_FORMAT, { kind: 'movie', title: 'Heat', extension: '.mkv' })).toBe(
      'Films/Heat.mkv',
    );
  });

  it('épisode avec titre', () => {
    expect(
      buildDestination(DEFAULT_EPISODE_FORMAT, {
        kind: 'episode',
        title: 'Breaking Bad',
        year: 2008,
        season: 1,
        episodes: [2],
        episodeTitle: "Cat's in the Bag...",
        extension: '.mkv',
      }),
    ).toBe("Series/Breaking Bad/Breaking Bad - 1x02 - Cat's in the Bag.mkv");
  });

  it('épisode sans titre, multi-épisodes', () => {
    expect(
      buildDestination(DEFAULT_EPISODE_FORMAT, { kind: 'episode', title: 'Show', season: 2, episodes: [3, 4], extension: '.mp4' }),
    ).toBe('Series/Show/Show - 2x03-E04.mp4');
  });

  it('assainit les caractères interdits sans créer de sous-dossier', () => {
    expect(buildDestination('{title}', { kind: 'movie', title: 'AC/DC: Live?', extension: '.mkv' })).toBe('ACDC - Live.mkv');
    expect(sanitizeSegment('Nom. ')).toBe('Nom');
  });

  it('refuse un gabarit vide', () => {
    expect(() => buildDestination('///', { kind: 'movie', title: 'X', extension: '' })).toThrow();
  });

  it('neutralise ..', () => {
    expect(buildDestination('../{title}', { kind: 'movie', title: 'X', extension: '.mkv' })).toBe('X.mkv');
  });
});

describe('namer — multi-disques', () => {
  it('suffixe « - cdN » avant l’extension (convention Plex/Jellyfin)', () => {
    expect(buildDestination(DEFAULT_MOVIE_FORMAT, { kind: 'movie', title: 'X', year: 2026, part: 2, extension: '.mkv' })).toBe(
      'Films/X (2026) - cd2.mkv',
    );
  });
});
