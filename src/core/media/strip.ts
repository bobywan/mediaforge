import { execFile } from 'node:child_process';
import { chmod, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { MediaToolError, missingToolError, probeTracks, type Track } from './probe.js';

const run = promisify(execFile);

// shortcut: un remux de plusieurs Go sur un NAS peut durer longtemps ; plafond arbitraire de 6 h, puis ffmpeg est tué et l'original reste intact.
const FFMPEG_TIMEOUT_MS = 6 * 3600_000;

export interface StripResult {
  dryRun: boolean;
  removed: Track[];
  kept: Track[];
  bytesBefore: number;
  /** `null` en dryRun (rien n'est écrit). */
  bytesAfter: number | null;
}

const isDefaultAudio = (t: Track): boolean => t.type === 'audio' && t.default;

// Un seul remux à la fois par fichier : sinon le nettoyage du temporaire de l'un supprimerait celui de l'autre.
const inProgress = new Set<string>();

/** Sépare les pistes à retirer (audio et sous-titres VFQ ou d'une autre langue que la VO et le français, audiodescription : `remove` donne la raison) de celles à garder ; refuse le no-op et un fichier qui n'aurait plus d'audio. */
export function planStrip(tracks: Track[]): { removed: Track[]; kept: Track[] } {
  const removed = tracks.filter((t) => t.remove);
  const kept = tracks.filter((t) => !t.remove);
  if (removed.length === 0) throw new MediaToolError("Aucune piste VFQ, audiodescription ou d'une autre langue détectée : rien à retirer.", 422, { noop: true });
  if (!kept.some((t) => t.type === 'audio')) throw new MediaToolError('Retirer ces pistes ne laisserait aucune piste audio : refusé.', 422, { noop: true });
  return { removed, kept };
}

/**
 * Arguments ffmpeg : tout est copié (chapitres, pièces jointes, sous-titres compris) sauf les flux listés ; `-n` ne remplace jamais un fichier existant.
 * `defaultAudio` : la piste audio par défaut est retirée, ffmpeg ne la reporte pas sur une autre (mkv : plus aucun audio « default »).
 */
export function buildStripArgs(input: string, output: string, removeIndexes: number[], defaultAudio = false): string[] {
  return ['-nostdin', '-hide_banner', '-v', 'error', '-n', '-i', input, '-map', '0', ...removeIndexes.flatMap((i) => ['-map', `-0:${i}`]), '-c', 'copy', ...(defaultAudio ? ['-disposition:a:0', 'default'] : []), output];
}

/**
 * Retire les pistes VFQ (audio et sous-titres), d'audiodescription et des autres langues que la VO (`originalLanguage`) et le français sans réencoder : remux dans un temporaire caché du même dossier (même conteneur),
 * vérification par ffprobe, puis rename atomique sur l'original. En cas d'échec le temporaire est supprimé et l'original reste intact.
 * Le nom (et celui des routes `/api/media/strip-quebec*`) est historique : à l'origine seul l'audio VFQ était retiré ; il est conservé pour ne pas casser l'API.
 */
export async function stripQuebecAudio(absPath: string, { dryRun = false, minAgeMs = 0, originalLanguage = null }: { dryRun?: boolean; minAgeMs?: number; originalLanguage?: string | null } = {}): Promise<StripResult> {
  const st = await stat(absPath); // pris avant ffprobe : sert aussi à détecter une modification pendant le remux
  const before = await probeTracks(absPath, originalLanguage);
  const { removed, kept } = planStrip(before.tracks);
  if (dryRun) return { dryRun, removed, kept, bytesBefore: before.sizeBytes, bytesAfter: null };

  if (minAgeMs > 0 && Date.now() - st.mtimeMs < minAgeMs) {
    throw new MediaToolError(`Fichier modifié il y a moins de ${Math.round(minAgeMs / 60_000)} min : téléchargement peut-être en cours.`, 409);
  }
  if (inProgress.has(absPath)) throw new MediaToolError('Un retrait est déjà en cours sur ce fichier.', 409);
  inProgress.add(absPath);

  // Point en tête : les scans ignorent les fichiers cachés ; l'extension reste la dernière pour que ffmpeg choisisse le même conteneur.
  const ext = path.extname(absPath);
  const tmp = path.join(path.dirname(absPath), `.${path.basename(absPath, ext)}.strip-tmp${ext}`);
  try {
    await rm(tmp, { force: true }); // reste d'un remux interrompu : `-n` refuserait d'écrire dessus
    try {
      await run('ffmpeg', buildStripArgs(absPath, tmp, removed.map((t) => t.index), removed.some(isDefaultAudio) && !kept.some(isDefaultAudio)), { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw missingToolError('ffmpeg', err);
      throw new MediaToolError('ffmpeg a échoué : fichier original conservé.', 500, { cause: err });
    }
    const after = await probeTracks(tmp);
    if (after.sizeBytes <= 0 || after.tracks.length !== kept.length || after.tracks.filter((t) => t.type === 'audio').length !== kept.filter((t) => t.type === 'audio').length) {
      throw new MediaToolError('Le fichier produit ne correspond pas aux pistes attendues : fichier original conservé.', 500);
    }
    const now = await stat(absPath);
    if (now.mtimeMs !== st.mtimeMs || now.size !== st.size) throw new MediaToolError('Le fichier a été modifié pendant le retrait : original conservé.', 409);
    await chmod(tmp, st.mode & 0o7777);
    await rename(tmp, absPath);
    return { dryRun, removed, kept, bytesBefore: before.sizeBytes, bytesAfter: after.sizeBytes };
  } finally {
    inProgress.delete(absPath);
    // Après un rename réussi le temporaire n'existe plus : force évite l'erreur.
    await rm(tmp, { force: true });
  }
}
