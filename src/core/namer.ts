export const DEFAULT_MOVIE_FORMAT = 'Films/{title} ({year})';
export const DEFAULT_EPISODE_FORMAT = 'Series/{title}/{title} - {season}x{episode:2} - {episodeTitle}';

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

const MAX_SEGMENT = 180;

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
    if (!/\{season(?::\d+)?\}/.test(format) || !/\{episode(?::\d+)?\}/.test(name) || !input.episodes?.length) {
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
  const part = input.part === undefined ? '' : ` - cd${input.part}`;
  return segments
    .map((s, i) => (i === last ? s.slice(0, MAX_SEGMENT) + part + input.extension : s.slice(0, MAX_SEGMENT)))
    .join('/');
}
