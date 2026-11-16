import { describe, expect, it } from 'vitest';
import { parseFilename } from '../src/core/parser/parseFilename.js';

describe('parseFilename — films', () => {
  it('extrait titre, année, qualité et groupe', () => {
    expect(parseFilename('Movie.Title.2010.1080p.BluRay.x264-GRP.mkv')).toMatchObject({
      title: 'Movie Title',
      year: 2010,
      kind: 'movie',
      resolution: '1080p',
      source: 'bluray',
      videoCodec: 'x264',
      releaseGroup: 'GRP',
      extension: 'mkv',
      episodes: [],
    });
  });

  it('gère une année entre parenthèses', () => {
    expect(parseFilename('Movie Title (2010).mkv')).toMatchObject({
      title: 'Movie Title',
      year: 2010,
      kind: 'movie',
    });
  });

  it('garde un nombre qui ressemble à une année dans le titre', () => {
    expect(parseFilename('Blade.Runner.2049.2017.1080p.BluRay.x264-GRP.mkv')).toMatchObject({
      title: 'Blade Runner 2049',
      year: 2017,
    });
  });

  it('gère un titre qui est une année', () => {
    expect(parseFilename('2012.2009.720p.BluRay.mkv')).toMatchObject({ title: '2012', year: 2009 });
  });

  it('gère les underscores et les anciens codecs', () => {
    expect(parseFilename('Some_Movie_Name_1999_DVDRip_XviD.avi')).toMatchObject({
      title: 'Some Movie Name',
      year: 1999,
      source: 'dvdrip',
      videoCodec: 'xvid',
    });
  });

  it('conserve le tiret dans le titre', () => {
    expect(parseFilename('Spider-Man.2002.720p.mkv')).toMatchObject({ title: 'Spider-Man', year: 2002 });
  });

  it('relève les tags de release', () => {
    const parsed = parseFilename('Movie.2010.EXTENDED.REMASTERED.1080p.BluRay.x264-GRP.mkv');
    expect(parsed.title).toBe('Movie');
    expect(parsed.tags).toEqual(expect.arrayContaining(['extended', 'remastered']));
  });

  it('ignore le dossier parent', () => {
    expect(parseFilename('/media/inbox/Movie.Title.2010.1080p.mkv').title).toBe('Movie Title');
    expect(parseFilename('C:\\media\\Movie.Title.2010.1080p.mkv').title).toBe('Movie Title');
  });

  it('renvoie unknown sans indice exploitable', () => {
    expect(parseFilename('random name.mkv')).toMatchObject({ title: 'random name', kind: 'unknown' });
  });
});

describe('parseFilename — séries', () => {
  it('lit SxxEyy', () => {
    const parsed = parseFilename('Show.Name.S01E02.720p.WEB-DL.mkv');
    expect(parsed).toMatchObject({
      title: 'Show Name',
      season: 1,
      episodes: [2],
      kind: 'episode',
      resolution: '720p',
      source: 'web-dl',
    });
    expect(parsed.releaseGroup).toBeUndefined();
  });

  it('lit 1x02', () => {
    expect(parseFilename('Show Name - 1x02.avi')).toMatchObject({
      title: 'Show Name',
      season: 1,
      episodes: [2],
      kind: 'episode',
    });
  });

  it('ne confond pas 1920x1080 avec un épisode', () => {
    const parsed = parseFilename('Movie.Title.2010.1920x1080.mkv');
    expect(parsed.kind).toBe('movie');
    expect(parsed.episodes).toEqual([]);
  });

  it('lit les épisodes doubles', () => {
    expect(parseFilename('Show.Name.S01E01E02.1080p.HDTV.x265-GRP.mkv')).toMatchObject({
      season: 1,
      episodes: [1, 2],
      videoCodec: 'x265',
      releaseGroup: 'GRP',
    });
  });

  it('lit les plages d\'épisodes', () => {
    expect(parseFilename('Show.Name.S02E05-E07.mkv')).toMatchObject({ season: 2, episodes: [5, 6, 7] });
  });

  it('garde l\'année avant l\'épisode', () => {
    expect(parseFilename('Show.2019.S03E10.2160p.WEB-DL.HEVC.mkv')).toMatchObject({
      title: 'Show',
      year: 2019,
      season: 3,
      episodes: [10],
      resolution: '2160p',
      videoCodec: 'hevc',
    });
  });

  it('gère une saison complète', () => {
    expect(parseFilename('Show Name S01.1080p.BluRay.mkv')).toMatchObject({
      title: 'Show Name',
      season: 1,
      episodes: [],
      kind: 'episode',
    });
  });
});

describe('parseFilename — animes / mangas', () => {
  it('lit le format [Groupe] Titre - 05 [1080p][CRC]', () => {
    expect(parseFilename('[SubsGroup] Anime Title - 05 [1080p][ABCD1234].mkv')).toMatchObject({
      title: 'Anime Title',
      episodes: [5],
      kind: 'anime',
      releaseGroup: 'SubsGroup',
      resolution: '1080p',
      crc: 'ABCD1234',
    });
  });

  it('lit la saison dans le titre', () => {
    expect(parseFilename('[Group] Title S2 - 12 [720p].mkv')).toMatchObject({
      title: 'Title',
      season: 2,
      episodes: [12],
      kind: 'anime',
    });
  });
});
