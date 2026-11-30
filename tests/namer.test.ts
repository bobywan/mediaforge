import { describe, expect, it } from 'vitest';
import { buildDestination, DEFAULT_EPISODE_FORMAT, DEFAULT_MOVIE_FORMAT, sanitizeSegment, type NameInput } from '../src/core/namer.js';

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

  it('épisode : gabarit sans saison ou sans numéro dans le nom du fichier, ou sans épisode : refusé', () => {
    const ep: NameInput = { kind: 'episode', title: 'Show', season: 2, episodes: [1], extension: '.mkv' };
    for (const format of ['{title} ({year})', 'Series/{title}/{episodeTitle}', 'Series/{title}/{title} - {episode:2}', 'Series/{episode:2}/{title}']) {
      expect(() => buildDestination(format, ep), format).toThrow(/season.*episode/);
    }
    expect(() => buildDestination(DEFAULT_EPISODE_FORMAT, { ...ep, episodes: [] })).toThrow();
    expect(buildDestination('Series/{title}/Saison {season}/{title} E{episode:2}', ep)).toBe('Series/Show/Saison 2/Show E01.mkv');
    expect(buildDestination('{title}', { kind: 'movie', title: 'X', extension: '.mkv' })).toBe('X.mkv'); // un film n'a besoin d'aucun numéro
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
