import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface Track {
  /** Index du flux dans le conteneur (celui de `-map 0:<index>` dans ffmpeg). */
  index: number;
  type: 'audio' | 'subtitle' | 'video';
  codec: string | null;
  language: string | null;
  title: string | null;
  /** Disposition « default » du conteneur (piste lue par défaut). */
  default: boolean;
  /** Piste audio français québécois (voir `isQuebecFrench`). */
  quebec: boolean;
}

export interface Probe {
  sizeBytes: number;
  tracks: Track[];
}

/** Erreur typée des outils ffmpeg ; `status` est le code HTTP que la route renvoie (cause technique dans `cause`, jamais dans le message : chemins absolus). */
export class MediaToolError extends Error {
  constructor(
    message: string,
    readonly status: 409 | 422 | 500 | 503,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'MediaToolError';
  }
}

export const missingToolError = (tool: string, cause?: unknown): MediaToolError =>
  new MediaToolError(`${tool} est introuvable : installer ffmpeg sur le serveur.`, 503, { cause });

const FRENCH = new Set(['fr', 'fre', 'fra']);
const QUEBEC_TITLE = /qu[ée]b|canad|\bvfq\b|\bvfc\b|fr[-_ ]?ca/i;

/**
 * Vrai pour une piste audio française dont le titre dit « québécois ».
 * shortcut: le code ISO seul ne distingue pas fr-CA de fr-FR (les deux sont `fre`), donc seul le titre de la piste
 * (ou un tag `language_ietf` fr-CA) peut la désigner ; une VFQ sans titre n'est jamais détectée ni supprimée.
 * Améliorer : lire `language_ietf` seul si les releases le renseignent, ou détecter par analyse audio.
 */
export function isQuebecFrench(track: { type: string; language: string | null; title: string | null; ietf?: string | null }): boolean {
  if (track.type !== 'audio') return false;
  const french = FRENCH.has((track.language ?? '').toLowerCase()) || /^fr-ca$/i.test(track.ietf ?? '');
  return french && QUEBEC_TITLE.test(track.title ?? '');
}

interface RawStream {
  index: number;
  codec_name?: string;
  codec_type?: string;
  disposition?: { default?: number };
  tags?: { language?: string; language_ietf?: string; title?: string };
}

const TYPES = new Set(['audio', 'subtitle', 'video']);

/** Pistes vidéo/audio/sous-titres d'un fichier (pièces jointes et données ignorées) via ffprobe. */
export async function probeTracks(absPath: string): Promise<Probe> {
  let stdout: string;
  try {
    ({ stdout } = await run(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name:stream_disposition=default:stream_tags=language,language_ietf,title', '-of', 'json', absPath],
      { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    ));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw missingToolError('ffprobe', err);
    throw new MediaToolError('Fichier illisible par ffprobe.', 422, { cause: err });
  }
  let streams: RawStream[];
  try {
    streams = (JSON.parse(stdout) as { streams?: RawStream[] }).streams ?? [];
  } catch (err) {
    throw new MediaToolError('Sortie de ffprobe invalide.', 500, { cause: err });
  }
  const tracks = streams
    .filter((s) => TYPES.has(s.codec_type ?? ''))
    .map((s): Track => {
      const type = s.codec_type as Track['type'];
      const language = s.tags?.language ?? null;
      const title = s.tags?.title ?? null;
      return { index: s.index, type, codec: s.codec_name ?? null, language, title, default: s.disposition?.default === 1, quebec: isQuebecFrench({ type, language, title, ietf: s.tags?.language_ietf }) };
    });
  return { sizeBytes: (await stat(absPath)).size, tracks };
}
