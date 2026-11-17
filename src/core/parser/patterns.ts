export const VIDEO_EXTENSIONS = new Set([
  'mkv', 'mp4', 'avi', 'mov', 'wmv', 'm4v', 'flv', 'webm', 'ts', 'mpg', 'mpeg', 'm2ts',
]);

export const RESOLUTION = /\b(2160p|1080[pi]|720p|576p|480p|4k|uhd)\b/i;
export const SOURCE =
  /\b(blu[ -]?ray|bdrip|brrip|remux|web[ -]?dl|web[ -]?rip|hdtv|dvdrip|hdrip)\b/i;
export const VIDEO_CODEC = /\b(x264|x265|h[ .]?26[45]|hevc|avc|xvid|divx|av1)\b/i;
export const AUDIO_CODEC = /\b(dts[ -]?hd|dts|truehd|atmos|e?ac3|aac|flac|ddp?[257] ?[01])\b/i;
export const FLAGS =
  /\b(proper|repack|extended|unrated|remastered|multi|vostfr|truefrench|french|hdr10|hdr|dv|imax|internal|limited)\b/gi;

/** S01E02, S01E01E02, S01E01-E03. Le groupe 3 contient la suite éventuelle. */
export const SEASON_EPISODE =
  /\bS(\d{1,2}) ?E(\d{1,3})((?: ?(?:E\d{1,3}|- ?E?\d{1,3}))*)(?![\dpi])/i;
/** 1x02 */
export const NXNN = /\b(\d{1,2})x(\d{2,3})\b/i;
/** Saison entière : S01 */
export const SEASON_ONLY = /\bS(\d{1,2})\b/i;
/** Format anime : " - 05" ou " - 05v2" */
export const ANIME_EPISODE = / - +(\d{1,4})(?:v\d)?(?= |$)/;

export const YEAR = /\b(19\d{2}|20\d{2})\b/g;

/** Marques de formatage invisibles (LRM/RLM, ZWSP, embeddings bidi, word joiner, BOM) qui s'invitent dans les noms copiés-collés. */
export const INVISIBLE = /[​-‏‪-‮⁠﻿]/g;
/** Épisode spécial : « Special 10 », « Spécial 10 », « OAV 10 », « OVA 10 » (saison 0). */
export const SPECIAL_EPISODE = /\b(?:sp[eé]cial|oav|ova)\s*(\d{1,3})\b/i;
/** Disque ou partie accolés au numéro : cd1, disc2, part1. « Part 2 » avec espace reste dans le titre. */
export const PART = /(?<=^|[\s._([-])(?:cd|dis[ck]|part)(\d{1,2})(?=$|[\s._)\]-])/i;
