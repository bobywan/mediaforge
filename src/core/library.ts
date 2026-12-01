import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { VIDEO_EXTENSIONS } from './parser/patterns.js';

export interface LibraryEntry {
  name: string;
  /** Chemin relatif à MEDIA_ROOT, séparateur `/`. */
  path: string;
  type: 'dir' | 'file';
  size?: number;
  /** Date de modification (ms), pour les fichiers de `scanVideos`. */
  mtimeMs?: number;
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

export const DEFAULT_SCAN_LIMIT = 1000;
export const MAX_SCAN_LIMIT = 5000;
export const DEFAULT_SCAN_DEPTH = 20;

export interface ScanOptions {
  /** Curseur opaque renvoyé par la page précédente (`next`). */
  cursor?: string;
  limit?: number;
  maxDepth?: number;
  /** Dossier illisible : appelé puis ignoré, le parcours continue. Sans lui, l'erreur est propagée. */
  onError?: (rel: string, err: unknown) => void;
}

/** Ordre de tri partagé par le parcours et la reprise ; le départage par code unit rend l'ordre total. */
const compareNames = (a: string, b: string): number =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);

/** Composants du curseur relatifs au dossier scanné ; le curseur est un chemin relatif à la racine. */
function parseCursor(cursor: string, base: string): string[] {
  const bad = () => new LibraryPathError('Curseur invalide.', 400);
  if (cursor.includes('\0')) throw bad();
  const prefix = base ? `${base}/` : '';
  if (!cursor.startsWith(prefix)) throw bad();
  const parts = cursor.slice(prefix.length).split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw bad();
  return parts;
}

export function isVideo(name: string): boolean {
  return VIDEO_EXTENSIONS.has(path.extname(name).slice(1).toLowerCase());
}

/**
 * Carte de la bibliothèque pour un chemin relatif à MEDIA_ROOT : le premier dossier sous la bibliothèque (dossier de premier niveau),
 * `Series/Show/S01/x.mkv` -> `Series/Show`. Un fichier posé à la racine d'une bibliothèque ou de MEDIA_ROOT est sa propre carte.
 */
export function cardFolder(rel: string): { folder: string; library: string } {
  const s = rel.split('/');
  return { folder: s.length > 2 ? `${s[0]}/${s[1]}` : rel, library: s.length > 1 ? s[0]! : '' };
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

/**
 * Une page de fichiers vidéo sous un dossier (liens symboliques non suivis), en parcours profondeur trié.
 * Le curseur est le chemin du dernier fichier émis : la reprise saute dossiers et entrées déjà passés
 * en les comparant composant par composant, sans les relire (seule la chaîne de dossiers du curseur est relue).
 */
export async function scanVideos(
  root: string,
  rel = '',
  { cursor, limit = DEFAULT_SCAN_LIMIT, maxDepth = DEFAULT_SCAN_DEPTH, onError }: ScanOptions = {},
): Promise<{ files: LibraryEntry[]; next: string | null }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT) {
    throw new LibraryPathError(`limit doit être un entier entre 1 et ${MAX_SCAN_LIMIT}.`, 400);
  }
  const { abs, rel: base } = await resolveInRoot(root, rel);
  const resume = cursor === undefined ? [] : parseCursor(cursor, base);
  const files: LibraryEntry[] = [];
  let more = false;

  async function walk(dir: string, relDir: string, depth: number, resuming: boolean): Promise<void> {
    if (depth > maxDepth) return;
    let dirents;
    try {
      dirents = (await readdir(dir, { withFileTypes: true })).sort((a, b) => compareNames(a.name, b.name));
    } catch (err) {
      if (!onError) throw err;
      onError(relDir, err);
      return;
    }
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue;
      let descend = false;
      if (resuming) {
        const c = compareNames(d.name, resume[depth]!);
        if (c < 0) continue;
        resuming = false;
        if (c === 0) {
          if (depth === resume.length - 1) continue; // le dernier fichier émis
          descend = true;
        }
      }
      const childRel = relDir ? `${relDir}/${d.name}` : d.name;
      if (d.isDirectory()) {
        await walk(path.join(dir, d.name), childRel, depth + 1, descend);
      } else if (d.isFile() && isVideo(d.name) && !descend) {
        if (files.length >= limit) {
          more = true;
          return;
        }
        const { size, mtimeMs } = await stat(path.join(dir, d.name));
        files.push({ name: d.name, path: childRel, type: 'file', size, mtimeMs });
      }
      if (more) return;
    }
  }

  await walk(abs, base, 0, resume.length > 0);
  return { files, next: more ? files[files.length - 1]!.path : null };
}
