import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { VIDEO_EXTENSIONS } from './parser/patterns.js';

export interface LibraryEntry {
  name: string;
  /** Chemin relatif à MEDIA_ROOT, séparateur `/`. */
  path: string;
  type: 'dir' | 'file';
  size?: number;
}

export interface LibraryListing {
  path: string;
  parent: string | null;
  entries: LibraryEntry[];
}

export class LibraryPathError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404,
  ) {
    super(message);
    this.name = 'LibraryPathError';
  }
}

const MAX_SCAN_FILES = 5000;
const MAX_SCAN_DEPTH = 8;

export function isVideo(name: string): boolean {
  return VIDEO_EXTENSIONS.has(path.extname(name).slice(1).toLowerCase());
}

const toRel = (p: string): string => p.split(path.sep).join('/');

/**
 * Résout un chemin relatif dans la racine, en refusant toute sortie
 * (`..`, chemin absolu, lien symbolique pointant hors de la racine).
 */
export async function resolveInRoot(root: string, rel: string): Promise<{ abs: string; rel: string }> {
  if (rel.includes('\0') || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    throw new LibraryPathError('Chemin invalide.', 400);
  }
  let realRoot: string;
  try {
    realRoot = await realpath(path.resolve(root));
  } catch {
    throw new LibraryPathError('Le dossier de la bibliothèque est introuvable.', 404);
  }
  const candidate = path.resolve(realRoot, rel);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    // Distinguer l'évasion lexicale (400) d'un simple chemin inexistant (404).
    const lexical = path.relative(realRoot, candidate);
    if (lexical.startsWith('..') || path.isAbsolute(lexical)) throw new LibraryPathError('Chemin invalide.', 400);
    throw new LibraryPathError('Dossier introuvable.', 404);
  }
  const relative = path.relative(realRoot, real);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new LibraryPathError('Chemin invalide.', 400);
  }
  return { abs: real, rel: toRel(relative) };
}

/** Sous-dossiers et fichiers vidéo d'un dossier (fichiers cachés ignorés), dossiers d'abord. */
export async function listDirectory(root: string, rel = ''): Promise<LibraryListing> {
  const { abs, rel: here } = await resolveInRoot(root, rel);
  const st = await stat(abs);
  if (!st.isDirectory()) throw new LibraryPathError("Ce chemin n'est pas un dossier.", 400);

  const dirents = await readdir(abs, { withFileTypes: true });
  const entries: LibraryEntry[] = [];
  for (const d of dirents) {
    if (d.name.startsWith('.')) continue;
    const childRel = here ? `${here}/${d.name}` : d.name;
    if (d.isDirectory()) {
      entries.push({ name: d.name, path: childRel, type: 'dir' });
    } else if (d.isFile() && isVideo(d.name)) {
      const { size } = await stat(path.join(abs, d.name));
      entries.push({ name: d.name, path: childRel, type: 'file', size });
    }
  }
  entries.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.type === 'dir' ? -1 : 1,
  );
  const parent = here === '' ? null : here.includes('/') ? here.slice(0, here.lastIndexOf('/')) : '';
  return { path: here, parent, entries };
}

/** Tous les fichiers vidéo sous un dossier (liens symboliques non suivis), borné en profondeur et en nombre. */
export async function scanVideos(
  root: string,
  rel = '',
): Promise<{ files: LibraryEntry[]; truncated: boolean }> {
  const { abs, rel: base } = await resolveInRoot(root, rel);
  const files: LibraryEntry[] = [];
  let truncated = false;

  async function walk(dir: string, relDir: string, depth: number): Promise<void> {
    if (truncated || depth > MAX_SCAN_DEPTH) return;
    const dirents = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
    );
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue;
      const childRel = relDir ? `${relDir}/${d.name}` : d.name;
      if (d.isDirectory()) {
        await walk(path.join(dir, d.name), childRel, depth + 1);
      } else if (d.isFile() && isVideo(d.name)) {
        if (files.length >= MAX_SCAN_FILES) {
          truncated = true;
          return;
        }
        files.push({ name: d.name, path: childRel, type: 'file', size: (await stat(path.join(dir, d.name))).size });
      }
      if (truncated) return;
    }
  }

  await walk(abs, base, 0);
  return { files, truncated };
}
