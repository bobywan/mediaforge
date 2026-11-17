import type { MediaKind, ParsedMedia } from '../types.js';
import {
  ANIME_EPISODE,
  AUDIO_CODEC,
  FLAGS,
  INVISIBLE,
  NXNN,
  PART,
  RESOLUTION,
  SEASON_EPISODE,
  SEASON_ONLY,
  SOURCE,
  SPECIAL_EPISODE,
  VIDEO_CODEC,
  VIDEO_EXTENSIONS,
  YEAR,
} from './patterns.js';

interface EpisodeInfo {
  index: number;
  season?: number;
  episodes: number[];
  anime?: boolean;
}

function canonResolution(value: string): string {
  const v = value.toLowerCase();
  return v === '4k' || v === 'uhd' ? '2160p' : v;
}

function canonSource(value: string): string {
  const v = value.toLowerCase().replace(/[ -]/g, '');
  return v === 'webdl' ? 'web-dl' : v;
}

function canonCodec(value: string): string {
  return value.toLowerCase().replace(/[ .]/g, '');
}

function expandEpisodes(first: number, tail: string): number[] {
  const episodes = [first];
  for (const m of tail.matchAll(/(-)? ?E?(\d{1,3})/gi)) {
    const n = Number(m[2]);
    const prev = episodes[episodes.length - 1] ?? first;
    if (m[1] && n > prev) {
      for (let i = prev + 1; i <= n; i++) episodes.push(i);
    } else {
      episodes.push(n);
    }
  }
  return episodes;
}

function findEpisode(norm: string, hasGroup: boolean): EpisodeInfo | undefined {
  const se = SEASON_EPISODE.exec(norm);
  if (se) {
    return {
      index: se.index,
      season: Number(se[1]),
      episodes: expandEpisodes(Number(se[2]), se[3] ?? ''),
    };
  }
  const nx = NXNN.exec(norm);
  if (nx) return { index: nx.index, season: Number(nx[1]), episodes: [Number(nx[2])] };

  // shortcut: « Special N » exige un titre avant (sinon « Special 17 (1999) » est un film) ; pas de numérotation absolue des spéciaux.
  const sp = SPECIAL_EPISODE.exec(norm);
  if (sp && norm.slice(0, sp.index).trim() !== '') return { index: sp.index, season: 0, episodes: [Number(sp[1])] };

  if (hasGroup) {
    const anime = ANIME_EPISODE.exec(norm);
    const digits = anime?.[1] ?? '';
    const looksLikeYear = digits.length === 4 && /^(19|20)\d{2}$/.test(digits);
    if (anime && !looksLikeYear) {
      return { index: anime.index, episodes: [Number(digits)], anime: true };
    }
  }

  const so = SEASON_ONLY.exec(norm);
  if (so) return { index: so.index, season: Number(so[1]), episodes: [] };
  return undefined;
}

/** Analyse un nom de fichier (ou un chemin) et en extrait les informations de média. */
export function parseFilename(input: string): ParsedMedia {
  const clean = input.replace(INVISIBLE, '');
  const name = clean.split(/[\\/]/).pop() ?? clean;

  let base = name;
  let extension: string | undefined;
  const extMatch = /\.([A-Za-z0-9]{2,4})$/.exec(name);
  const ext = extMatch?.[1]?.toLowerCase();
  if (extMatch && ext && VIDEO_EXTENSIONS.has(ext)) {
    extension = ext;
    base = name.slice(0, -extMatch[0].length);
  }

  // Les positions restent alignées entre `work` et `norm` : on ne fait que remplacer des caractères.
  let work = base;
  let releaseGroup: string | undefined;
  const lead = /^\s*\[([^\]]+)\]/.exec(work);
  if (lead) {
    releaseGroup = lead[1]?.trim();
    work = ' '.repeat(lead[0].length) + work.slice(lead[0].length);
  }
  // shortcut: « part1 » accolé uniquement ; « Part.1 » ou « Part 1 » restent dans le titre (faux négatif voulu plutôt que de manger un titre).
  let part: number | undefined;
  const pm = PART.exec(work);
  if (pm) {
    part = Number(pm[1]);
    work = work.slice(0, pm.index) + ' '.repeat(pm[0].length) + work.slice(pm.index + pm[0].length);
  }
  const crc = /\[([0-9A-Fa-f]{8})\]/.exec(base)?.[1]?.toUpperCase();
  const norm = work.replace(/[._[\]()]/g, ' ');

  const episode = findEpisode(norm, releaseGroup !== undefined);

  const qualityIndexes = [RESOLUTION, SOURCE, VIDEO_CODEC, AUDIO_CODEC]
    .map((re) => re.exec(norm)?.index)
    .filter((i): i is number => i !== undefined);
  const qualityIndex = qualityIndexes.length > 0 ? Math.min(...qualityIndexes) : Infinity;
  const boundary = Math.min(episode?.index ?? Infinity, qualityIndex, norm.length);

  let yearIndex: number | undefined;
  let year: number | undefined;
  for (const m of norm.matchAll(YEAR)) {
    if (m.index < boundary && norm.slice(0, m.index).trim() !== '') {
      yearIndex = m.index;
      year = Number(m[1]);
    }
  }

  const cutoff = yearIndex ?? boundary;
  let title = norm
    .slice(0, cutoff)
    .replace(/\s+/g, ' ')
    .replace(/^[\s-]+|[\s-]+$/g, '');

  let season = episode?.season;
  if (episode?.anime) {
    const s = /\s+S(\d{1,2})$/i.exec(title);
    if (s) {
      season = Number(s[1]);
      title = title.slice(0, s.index);
    }
  }

  const tail = norm.slice(cutoff);
  const resolution = RESOLUTION.exec(tail)?.[1];
  const source = SOURCE.exec(tail)?.[1];
  const videoCodec = VIDEO_CODEC.exec(tail)?.[1];
  const audioCodec = AUDIO_CODEC.exec(tail)?.[1];
  const tags = [...new Set([...tail.matchAll(FLAGS)].map((m) => (m[1] ?? '').toLowerCase()))];

  if (!releaseGroup && Number.isFinite(qualityIndex)) {
    const g = /-([A-Za-z0-9]+)$/.exec(work.trimEnd());
    if (g && g.index >= qualityIndex && !/web$/i.test(work.slice(0, g.index)) && !RESOLUTION.test(g[1] ?? '')) {
      releaseGroup = g[1];
    }
  }

  let kind: MediaKind = 'unknown';
  if (episode?.anime) kind = 'anime';
  else if (episode) kind = 'episode';
  else if (year !== undefined || resolution || source || videoCodec) kind = 'movie';

  const parsed: ParsedMedia = { raw: input, title, episodes: episode?.episodes ?? [], kind, tags };
  if (year !== undefined) parsed.year = year;
  if (part !== undefined) parsed.part = part;
  if (season !== undefined) parsed.season = season;
  if (resolution) parsed.resolution = canonResolution(resolution);
  if (source) parsed.source = canonSource(source);
  if (videoCodec) parsed.videoCodec = canonCodec(videoCodec);
  if (audioCodec) parsed.audioCodec = canonCodec(audioCodec);
  if (releaseGroup) parsed.releaseGroup = releaseGroup;
  if (crc) parsed.crc = crc;
  if (extension) parsed.extension = extension;
  return parsed;
}
