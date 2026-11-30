import { stat } from 'node:fs/promises';
import { resolveInRoot } from '../core/library.js';
import { DETECTION_VERSION, MediaToolError } from '../core/media/probe.js';
import type { LibraryIndex } from './libraryIndex.js';
import type { ProbeCache } from './probeCache.js';

/** Au-delà, la sonde mémorisée dans l'index n'est plus crue : le fichier est re-sondé avant un retrait. */
export const PROBE_MAX_AGE_MS = 7 * 24 * 3600_000;

/**
 * Avant un retrait : si l'index est périmé pour ce fichier (taille ou date différentes, sonde de plus de `PROBE_MAX_AGE_MS`
 * ou d'une autre version de la règle de détection), re-sonde ce seul fichier et met l'index à jour, sans re-scan.
 * Renvoie ce qui s'est passé (message pour l'élément du lot), ou `undefined` si l'index était à jour ou le fichier n'y figure pas.
 * Ne lève jamais : une réanalyse impossible ne doit pas empêcher le retrait (qui sonde de toute façon le fichier lui-même).
 */
export async function refreshProbe(
  index: LibraryIndex,
  probes: ProbeCache,
  mediaRoot: string,
  rel: string,
  originalLanguage: () => Promise<string | null>,
  now: number = Date.now(),
): Promise<string | undefined> {
  const row = index.probeInfo(rel);
  if (!row) return undefined;
  try {
    const { abs } = await resolveInRoot(mediaRoot, rel);
    const st = await stat(abs);
    const changed = st.size !== row.size || Math.floor(st.mtimeMs) !== row.mtime;
    const old = row.probedAt === null || row.detection !== DETECTION_VERSION || now - row.probedAt > PROBE_MAX_AGE_MS;
    if (!changed && !old) return undefined;
    const tracks = await probes.vfqTracks(rel, abs, st.size, st.mtimeMs, await originalLanguage(), true);
    index.setProbe(rel, tracks, now);
    return `${changed ? 'Fichier modifié depuis le scan' : `Sonde de plus de ${PROBE_MAX_AGE_MS / 86_400_000} jours`} : re-sondé (${tracks} piste(s) à retirer).`;
  } catch (err) {
    return `Re-sonde impossible : ${err instanceof MediaToolError ? err.message : 'fichier illisible ou disparu.'}`;
  }
}
