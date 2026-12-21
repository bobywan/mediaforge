import { lstat, mkdir, realpath, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { isVideo, LibraryPathError, resolveInRoot } from './library.js';

export interface RenameOp {
  from: string;
  to: string;
}

export interface RenameResult extends RenameOp {
  status: 'renamed' | 'skipped' | 'error';
  error?: string;
}

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * Valide un chemin de destination (qui n'existe pas forcément) : il doit rester dans la racine,
 * y compris à travers les liens symboliques des dossiers existants. Renvoie le chemin absolu.
 */
export async function resolveNewPath(root: string, rel: string): Promise<string> {
  if (!rel || rel.includes('\0') || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    throw new LibraryPathError('Chemin de destination invalide.', 400);
  }
  const realRoot = await realpath(path.resolve(root));
  const candidate = path.resolve(realRoot, rel);
  if (!inside(realRoot, candidate) || candidate === realRoot) {
    throw new LibraryPathError('Chemin de destination invalide.', 400);
  }
  // Plus proche ancêtre existant : son chemin réel doit lui aussi être dans la racine.
  let ancestor = path.dirname(candidate);
  for (;;) {
    try {
      const real = await realpath(ancestor);
      if (!inside(realRoot, real)) throw new LibraryPathError('Chemin de destination invalide.', 400);
      break;
    } catch (err) {
      if (err instanceof LibraryPathError) throw err;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new LibraryPathError('Chemin de destination invalide.', 400);
      ancestor = parent;
    }
  }
  return candidate;
}

export async function pathExists(abs: string): Promise<boolean> {
  try {
    await lstat(abs);
    return true;
  } catch {
    return false;
  }
}

/**
 * Déplace/renomme des vidéos à l'intérieur de la racine. N'écrase jamais un fichier existant ; refuse une source modifiée depuis moins de `minAgeMs` (téléchargement possible),
 * sauf si `writtenByUs(source, taille, mtimeMs)` répond vrai (fichier que MediaForge vient lui-même de réécrire).
 * Un échec n'interrompt jamais la suite. Deux opérations de la requête qui visent la même destination (casse ignorée) sont refusées toutes les deux : aucune n'est déplacée.
 */
export async function applyRenames(root: string, ops: RenameOp[], minAgeMs = 0, writtenByUs?: (rel: string, size: number, mtimeMs: number) => boolean): Promise<RenameResult[]> {
  const targets = await Promise.all(ops.map((op) => resolveNewPath(root, op.to).then((d) => d.toLowerCase(), () => null)));
  const taken = new Map<string, number>();
  for (const t of targets) if (t) taken.set(t, (taken.get(t) ?? 0) + 1);
  const results: RenameResult[] = [];
  for (const [i, op] of ops.entries()) {
    try {
      const target = targets[i];
      if (target && taken.get(target)! > 1) throw new LibraryPathError('Même destination qu’une autre opération de la requête : refusé.', 400);
      const source = await resolveInRoot(root, op.from);
      const st = await stat(source.abs);
      if (!st.isFile() || !isVideo(source.abs)) {
        throw new LibraryPathError('La source doit être un fichier vidéo.', 400);
      }
      if (minAgeMs > 0 && Date.now() - st.mtimeMs < minAgeMs && !writtenByUs?.(source.rel, st.size, st.mtimeMs)) {
        throw new LibraryPathError(`Fichier modifié il y a moins de ${Math.round(minAgeMs / 60_000)} min : téléchargement peut-être en cours.`, 400);
      }
      if (!isVideo(op.to)) throw new LibraryPathError('La destination doit garder une extension vidéo.', 400);
      const dest = await resolveNewPath(root, op.to);
      if (dest === source.abs) {
        results.push({ ...op, status: 'skipped' });
        continue;
      }
      if (await pathExists(dest)) {
        results.push({ ...op, status: 'error', error: 'La destination existe déjà.' });
        continue;
      }
      await mkdir(path.dirname(dest), { recursive: true });
      await rename(source.abs, dest);
      results.push({ ...op, status: 'renamed' });
    } catch (err) {
      const message =
        err instanceof LibraryPathError
          ? err.message
          : (err as NodeJS.ErrnoException).code === 'EXDEV'
            ? 'Déplacement entre deux volumes non supporté.'
            : `Échec du renommage (${(err as NodeJS.ErrnoException).code ?? 'erreur'}).`; // pas de message brut : il peut contenir un chemin absolu du serveur, désormais persisté
      results.push({ ...op, status: 'error', error: message });
    }
  }
  return results;
}
