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
  /** Pourquoi la piste sera retirée (voir `trackRemoval`) ; `null` : elle est conservée. */
  remove: 'vfq' | 'ad' | null;
  /** Piste VFQ (audio ou sous-titres) : `remove === 'vfq'`. Gardé pour compatibilité de l'API. */
  quebec: boolean;
}

export interface Probe {
  sizeBytes: number;
  tracks: Track[];
}

/**
 * Erreur typée des outils ffmpeg ; `status` est le code HTTP que la route renvoie (cause technique dans `cause`, jamais dans le message : chemins absolus).
 * `noop` : rien à retirer (et non un échec) ; un lot classe ces fichiers « ignorés » plutôt qu'en erreur.
 */
export class MediaToolError extends Error {
  readonly noop: boolean;
  constructor(
    message: string,
    readonly status: 409 | 422 | 500 | 503,
    options?: { cause?: unknown; noop?: boolean },
  ) {
    super(message, options);
    this.name = 'MediaToolError';
    this.noop = options?.noop ?? false;
  }
}

export const missingToolError = (tool: string, cause?: unknown): MediaToolError =>
  new MediaToolError(`${tool} est introuvable : installer ffmpeg sur le serveur.`, 503, { cause });

const FRENCH = new Set(['fr', 'fre', 'fra']);
const QUEBEC_TITLE = /qu[ée]b|canad|\bvfq\b|\bvfc\b|fr[-_ ]?ca/i;
const AD_TITLE = /audio[ -]?desc|description audio/i; // couvre aussi « audiodescription »
const AD_ABBR = /\bAD\b/; // sensible à la casse : « Mad Max » ou « Adventure » ne doivent pas matcher

/**
 * Version de la règle de détection ci-dessous : à incrémenter à chaque changement, le cache de sonde ignore les lignes d'une autre version.
 * 2 : sous-titres VFQ et audiodescription (1 : audio VFQ seulement).
 */
export const DETECTION_VERSION = 3;

/**
 * Pourquoi une piste doit être retirée, ou `null`.
 * - `vfq` : piste audio ou sous-titres, langue française ET titre québécois.
 * - `ad` : piste audio d'audiodescription (disposition `visual_impaired` ou titre), quelle que soit la langue.
 * shortcut: le code ISO seul ne distingue pas fr-CA de fr-FR (les deux sont `fre`), donc seul le titre de la piste
 * (ou un tag `language_ietf` fr-CA) peut la désigner ; une VFQ sans titre n'est jamais détectée ni supprimée.
 * Améliorer : lire `language_ietf` seul si les releases le renseignent, ou détecter par analyse audio.
 */
export function trackRemoval(track: { type: string; language: string | null; title: string | null; ietf?: string | null; visualImpaired?: boolean }): Track['remove'] {
  const title = track.title ?? '';
  if (track.type !== 'audio' && track.type !== 'subtitle') return null;
  const french = FRENCH.has((track.language ?? '').toLowerCase()) || /^fr-ca$/i.test(track.ietf ?? '');
  if (french && QUEBEC_TITLE.test(title)) return 'vfq';
  if (track.type === 'audio' && (track.visualImpaired || AD_TITLE.test(title) || AD_ABBR.test(title))) return 'ad';
  return null;
}

interface RawStream {
  index: number;
  codec_name?: string;
  codec_type?: string;
  disposition?: { default?: number; visual_impaired?: number };
  tags?: { language?: string; language_ietf?: string; title?: string };
}

const TYPES = new Set(['audio', 'subtitle', 'video']);

/** Pistes vidéo/audio/sous-titres d'un fichier (pièces jointes et données ignorées) via ffprobe. */
export async function probeTracks(absPath: string): Promise<Probe> {
  let stdout: string;
  try {
    ({ stdout } = await run(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name:stream_disposition=default,visual_impaired:stream_tags=language,language_ietf,title', '-of', 'json', absPath],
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
      const remove = trackRemoval({ type, language, title, ietf: s.tags?.language_ietf, visualImpaired: s.disposition?.visual_impaired === 1 });
      return { index: s.index, type, codec: s.codec_name ?? null, language, title, default: s.disposition?.default === 1, remove, quebec: remove === 'vfq' };
    });
  return { sizeBytes: (await stat(absPath)).size, tracks };
}
