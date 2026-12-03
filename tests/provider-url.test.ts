import { describe, expect, it } from 'vitest';
import { parseProviderUrl } from '../src/api/providerUrl.js';

describe('parseProviderUrl', () => {
  it.each([
    ['https://www.themoviedb.org/movie/1352086-les-duos-impossibles-partie-2?language=fr', { provider: 'tmdb', id: '1352086', type: 'movie' }],
    ['https://themoviedb.org/movie/603', { provider: 'tmdb', id: '603', type: 'movie' }],
    ['themoviedb.org/tv/1399-game-of-thrones', { provider: 'tmdb', id: '1399', type: 'series' }],
    ['https://www.themoviedb.org/tv/1399-game-of-thrones/', { provider: 'tmdb', id: '1399', type: 'series' }],
    ['https://www.themoviedb.org/tv/1399/season/1', { provider: 'tmdb', id: '1399', type: 'series' }],
    ['https://www.themoviedb.org/fr/movie/603-matrix', { provider: 'tmdb', id: '603', type: 'movie' }],
    ['  https://www.themoviedb.org/tv/1399#cast  ', { provider: 'tmdb', id: '1399', type: 'series' }],
    ['https://www.tvmaze.com/shows/82/game-of-thrones', { provider: 'tvmaze', id: '82', type: 'series' }],
    ['tvmaze.com/shows/82', { provider: 'tvmaze', id: '82', type: 'series' }],
  ])('reconnaît %s', (input, expected) => {
    expect(parseProviderUrl(input)).toEqual(expected);
  });

  it.each([
    ['', 'vide'],
    ['Game of Thrones', 'texte libre'],
    ['https://example.com/movie/603', 'autre hôte'],
    ['https://themoviedb.org.evil.com/movie/603', 'hôte qui commence comme TMDb'],
    ['https://evil.com/?u=https://www.themoviedb.org/movie/603', 'URL imbriquée'],
    ['https://user:pw@www.themoviedb.org/movie/603', 'identifiants dans l’URL'],
    ['https://www.themoviedb.org:8443/movie/603', 'port inhabituel'],
    ['ftp://www.themoviedb.org/movie/603', 'protocole inattendu'],
    ['https://www.themoviedb.org/movie/abc-matrix', 'id non numérique'],
    ['https://www.themoviedb.org/movie/603abc', 'id suivi de lettres'],
    ['https://www.themoviedb.org/person/6193-leonardo-dicaprio', 'fiche de personne'],
    ['https://www.themoviedb.org/movie', 'sans id'],
    ['https://www.tvmaze.com/shows/abc/x', 'id TVmaze non numérique'],
    ['https://www.tvmaze.com/people/1/x', 'fiche de personne TVmaze'],
    ['https://www.tvmaze.com/shows/', 'sans id TVmaze'],
  ])('rejette %s (%s)', (input) => {
    expect(parseProviderUrl(input)).toBeNull();
  });
});
