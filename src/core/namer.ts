/** Gabarits du nom de fichier seul (le fichier garde son dossier). */
export const DEFAULT_MOVIE_FORMAT = '{title} ({year})';
export const DEFAULT_EPISODE_FORMAT = '{title} - {season}x{episode:2} - {episodeTitle}';

export interface NameInput {
  kind: 'movie' | 'episode';
  title: string;
  year?: number | undefined;
  season?: number | undefined;
  episodes?: number[] | undefined;
  episodeTitle?: string | undefined;
  /** Disque/partie : ajoute « - cdN » avant l'extension (Plex/Jellyfin). */
  part?: number | undefined;
  /** Extension avec le point (ex. `.mkv`), ou chaîne vide. */
  extension: string;
}

/** Limite d'un nom en octets UTF-8 : 255 sur ext4/btrfs/SMB/NFS, avec une marge. */
const MAX_BYTES = 240;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Coupe à `max` octets UTF-8 sans casser un caractère, puis retire les points et espaces finaux laissés par la coupe. */
export function truncateBytes(s: string, max: number): string {
  let bytes = 0;
  let out = '';
  for (const ch of s) {
    bytes += Buffer.byteLength(ch);
    if (bytes > max) break;
    out += ch;
  }
  return out.replace(/[. ]+$/, '');
}

/** Windows refuse CON, NUL, COM1… (avec ou sans extension) : un `_` les rend valides. */
const unreserve = (s: string): string => (RESERVED.test(s) ? s.replace(/^[^.]*/, (m) => `${m}_`) : s);

/** Nettoie un nom de fichier ou de dossier (caractères interdits sous Windows/SMB, points et espaces finaux). */
export function sanitizeSegment(s: string): string {
  return s
    .replace(/:/g, ' -')
    .replace(/[<>"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
}

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

/**
 * Jetons : {title} {year} {season[:N]} {episode[:N]} {episodeTitle}. `:N` complète avec des zéros.
 * Les parties optionnelles (` ({year})`, ` - {episodeTitle}`) disparaissent quand la valeur manque.
 * Le séparateur `/` du gabarit crée des sous-dossiers ; le dernier segment reçoit l'extension.
 */
export function buildDestination(format: string, input: NameInput): string {
  // Un épisode doit toujours porter sa saison et son numéro dans son nom (le dernier segment) : sinon des épisodes différents visent le même fichier.
  if (input.kind === 'episode') {
    const name = format.slice(format.lastIndexOf('/') + 1);
    if (!/\{season(?::\d+)?\}/.test(name) || !/\{episode(?::\d+)?\}/.test(name) || !input.episodes?.length) {
      throw new Error("Gabarit d'épisode invalide : le nom du fichier doit contenir {season} et {episode}.");
    }
  }
  let f = format;
  if (input.year === undefined) {
    f = f.replace(/\s*\(\{year(?::\d+)?\}\)/g, '').replace(/\s*[-–]\s*\{year(?::\d+)?\}/g, '').replace(/\{year(?::\d+)?\}/g, '');
  }
  if (!input.episodeTitle) {
    f = f.replace(/\s*[-–]\s*\{episodeTitle\}/g, '').replace(/\{episodeTitle\}/g, '');
  }

  const episodes = input.episodes ?? [];
  const render = (name: string, width: number): string => {
    switch (name) {
      case 'title':
        return sanitizeSegment(input.title);
      case 'year':
        return input.year === undefined ? '' : String(input.year);
      case 'season':
        return pad(input.season ?? 1, width);
      case 'episode':
        return episodes.map((e, i) => (i === 0 ? pad(e, width) : `E${pad(e, width)}`)).join('-');
      case 'episodeTitle':
        return sanitizeSegment(input.episodeTitle ?? '');
      default:
        return '';
    }
  };

  const filled = f.replace(/\{(\w+)(?::(\d+))?\}/g, (_m, name: string, width?: string) =>
    render(name, width ? Number(width) : 0),
  );

  const segments = filled
    .split('/')
    .map(sanitizeSegment)
    .filter((s) => s !== '' && s !== '.' && s !== '..');
  if (segments.length === 0) throw new Error('Gabarit de nommage invalide : nom vide.');

  const last = segments.length - 1;
  const suffix = (input.part === undefined ? '' : ` - cd${input.part}`) + input.extension;
  const budget = Math.max(MAX_BYTES - Buffer.byteLength(suffix), 1);
  return segments
    .map((s, i) => (i === last ? unreserve(truncateBytes(s, budget - 1)) + suffix : unreserve(truncateBytes(s, MAX_BYTES - 1))))
    .join('/');
}
