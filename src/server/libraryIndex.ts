import type { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { MediaMatch } from '../api/provider.js';
import { cardFolder, type LibraryEntry } from '../core/library.js';
import type { ScoredMatch } from '../core/matcher.js';
import { DETECTION_VERSION } from '../core/media/probe.js';
import { VIDEO_EXTENSIONS } from '../core/parser/patterns.js';
import { REVIEW_THRESHOLD, type PlanItem } from './planService.js';

export const INDEX_STATES = ['pending', 'ok', 'to_rename', 'no_match', 'conflict', 'duplicate', 'ignored'] as const;
export type IndexState = (typeof INDEX_STATES)[number];

export interface IndexResult {
  /** `duplicate` n'est jamais un verdict de fichier : il est calculé sur tout l'index (`markDuplicates`). */
  state: Exclude<IndexState, 'pending' | 'ignored' | 'duplicate'>;
  destination?: string | undefined;
  match?: PlanItem['match'] | undefined;
  message?: string | undefined;
  /** VO (ISO 639-1) du meilleur résultat ; sert à la sonde des pistes (langues à retirer). */
  originalLanguage?: string | undefined;
}

/** Colonnes ajoutées après la création de la table : ajoutées à la première ouverture d'une base plus ancienne. */
const EXTRA_COLUMNS: [name: string, type: string][] = [
  ['original_language', 'TEXT'],
  // Pistes à retirer (VFQ, audiodescription, autres langues) ; NULL : pas encore sondé, ou sonde en échec.
  ['tracks_to_remove', 'INTEGER'],
  ['probed_at', 'INTEGER'],
  ['probe_detection', 'INTEGER'],
  // 1 : taille et date actuelles ont été écrites par MediaForge (retrait de pistes) ; le fichier n'est donc pas en cours de téléchargement. Remis à NULL dès que le scan voit autre chose.
  ['written_by_us', 'INTEGER'],
];

export type LibraryGroup = NonNullable<PlanItem['match']> & { files: number; lowest: number; folder: string; library: string; states: Partial<Record<IndexState, number>> };

export type ErrorKind = 'strip' | 'rename';
export interface BatchError {
  kind: ErrorKind;
  path: string;
  message: string;
  at: number;
}

export interface CleanItem {
  path: string;
  size: number;
  mtime: number;
  tracks: number;
  probedAt: number | null;
}

/** Destination sans extension vidéo ni casse : `Films/X (2020).mkv` et `films/x (2020).MP4` revendiquent le même film. */
const claimKey = (destination: string): string => {
  const ext = path.posix.extname(destination);
  return (VIDEO_EXTENSIONS.has(ext.slice(1).toLowerCase()) ? destination.slice(0, -ext.length) : destination).toLowerCase();
};

/**
 * Restreint une requête aux chemins sous ces dossiers ou égaux à ces fichiers (relatifs à MEDIA_ROOT) ; sans périmètre, aucune restriction.
 * L'intervalle [`d/`, `d0`) couvre tout ce qui commence par `d/` ('0' suit '/') : `Series/A` n'englobe pas `Series/A 2`.
 */
function scopeSql(within?: string | string[]): { sql: string; args: string[] } {
  const list = typeof within === 'string' ? [within] : within;
  if (!list?.length) return { sql: '', args: [] };
  return {
    sql: ` AND (${list.map(() => '(path = ? OR (path >= ? AND path < ?))').join(' OR ')})`,
    args: list.flatMap((w) => [w, `${w}/`, `${w}0`]),
  };
}

interface Claim {
  path: string;
  state: IndexState;
  message: string | null;
}

interface Row {
  path: string;
  size: number;
  mtime: number;
  state: IndexState;
  destination: string | null;
  match_json: string | null;
  message: string | null;
  fmt_hash: string | null;
}

/** Index SQLite de la bibliothèque : un état par fichier vidéo. `db` est partagée avec ApiCache. */
export class LibraryIndex {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, state TEXT NOT NULL,
      destination TEXT, match_json TEXT, message TEXT, fmt_hash TEXT, checked_at INTEGER)`);
    db.exec('CREATE INDEX IF NOT EXISTS files_state_path ON files (state, path)');
    const columns = db.prepare('PRAGMA table_info(files)').all().map((c) => c.name);
    for (const [name, type] of EXTRA_COLUMNS) if (!columns.includes(name)) db.exec(`ALTER TABLE files ADD COLUMN ${name} ${type}`);
    db.exec('CREATE INDEX IF NOT EXISTS files_clean ON files (path) WHERE tracks_to_remove > 0');
    db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    // Dernières erreurs d'un lot (retrait ou renommage), conservées au redémarrage jusqu'à ce qu'un lot du même type les remplace ou qu'on les écarte.
    db.exec(`CREATE TABLE IF NOT EXISTS batch_errors (
      kind TEXT NOT NULL, path TEXT NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, path))`);
    // Association choisie à la main, par chemin : survit aux changements de la ligne `files` (repassée `pending`, oubliée après un renommage)
    // pour que le scan suivant ne refasse pas une recherche automatique.
    db.exec('CREATE TABLE IF NOT EXISTS manual_matches (path TEXT PRIMARY KEY, choice_json TEXT NOT NULL)');
    // OMDb et AniDB ont été retirés : leurs associations (même manuelles) repassent `pending` pour être re-vérifiées par TMDb/TVmaze,
    // sinon le verrou de dossier (`folderMatch`) imposerait un fournisseur disparu. Sans effet une fois les lignes migrées.
    db.exec(`UPDATE files SET state = 'pending', destination = NULL, match_json = NULL, message = NULL
      WHERE state != 'ignored' AND CASE WHEN json_valid(match_json) THEN json_extract(match_json, '$.provider') END IN ('omdb', 'anidb')`);
  }

  private getSetting<T = string[]>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : null;
  }

  private setSetting(key: string, value: unknown): void {
    this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
  }

  /** Opérations qui annulent le dernier renommage (survivent au rechargement de la page et au redémarrage) ; vide = rien à annuler. */
  lastRename(): { from: string; to: string }[] {
    return this.getSetting<{ from: string; to: string }[]>('last_rename') ?? [];
  }

  setLastRename(ops: { from: string; to: string }[]): void {
    this.setSetting('last_rename', ops);
  }

  /** Dossiers choisis dans l'interface ; `null` = jamais choisi (la variable SCAN_FOLDERS s'applique). Liste vide = tout. */
  getScanFolders(): string[] | null {
    return this.getSetting('scan_folders');
  }

  setScanFolders(folders: string[]): void {
    this.setSetting('scan_folders', folders);
  }

  /** Bibliothèques affichées dans la barre latérale (préférence d'affichage, ne filtre aucune donnée) ; liste vide = toutes. */
  getVisibleLibraries(): string[] {
    return this.getSetting('visible_libraries') ?? [];
  }

  setVisibleLibraries(libraries: string[]): void {
    this.setSetting('visible_libraries', libraries);
  }

  /** Tout ou rien : un seul commit pour un lot (sans transaction, chaque écriture serait un fsync). */
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Enregistre les fichiers vus par le scan. Une ligne reste telle quelle si taille, date et format sont
   * inchangés (un fichier ignoré ne dépend pas du format) ; sinon elle repasse `pending`.
   */
  touch(entries: LibraryEntry[], fmtHash: string): void {
    const get = this.db.prepare('SELECT size, mtime, state, fmt_hash FROM files WHERE path = ?');
    const upsert = this.db.prepare(
      `INSERT INTO files (path, size, mtime, state) VALUES (?, ?, ?, 'pending')
       ON CONFLICT (path) DO UPDATE SET
         tracks_to_remove = CASE WHEN files.size = excluded.size AND files.mtime = excluded.mtime THEN files.tracks_to_remove END,
         probed_at = CASE WHEN files.size = excluded.size AND files.mtime = excluded.mtime THEN files.probed_at END,
         probe_detection = CASE WHEN files.size = excluded.size AND files.mtime = excluded.mtime THEN files.probe_detection END,
         written_by_us = CASE WHEN files.size = excluded.size AND files.mtime = excluded.mtime THEN files.written_by_us END,
         size = excluded.size, mtime = excluded.mtime, state = 'pending', destination = NULL, match_json = NULL, message = NULL`,
    );
    let changed = false;
    this.tx(() => {
      for (const e of entries) {
        const size = e.size ?? 0;
        const mtime = Math.floor(e.mtimeMs ?? 0);
        const row = get.get(e.path) as Pick<Row, 'size' | 'mtime' | 'state' | 'fmt_hash'> | undefined;
        const same =
          row?.size === size &&
          row.mtime === mtime &&
          (row.state === 'ignored' || (row.state !== 'pending' && row.fmt_hash === fmtHash));
        if (!same) {
          upsert.run(e.path, size, mtime);
          changed = true;
        }
      }
    });
    if (changed) this.markDuplicates(); // un fichier modifié quitte son groupe de doublons, même s'il reste en attente
  }

  /** Chemins à (re)vérifier, au plus `limit`, par ordre alphabétique ; ceux modifiés après `maxMtime` (ms) sont écartés (trop récents), sauf ceux que MediaForge vient d'écrire (`written_by_us`). `within` : seulement sous ces dossiers ou fichiers. */
  pending(limit: number, maxMtime = Number.MAX_SAFE_INTEGER, within?: string[]): string[] {
    const { sql, args } = scopeSql(within);
    const rows = this.db.prepare(`SELECT path FROM files WHERE state = 'pending' AND (mtime <= ? OR written_by_us = 1)${sql} ORDER BY path LIMIT ?`).all(maxMtime, ...args, limit);
    return rows.map((r) => r.path as string);
  }

  /** Nombre de fichiers `pending` (dans le périmètre `within`, sinon tous). */
  countPending(within?: string[]): number {
    const { sql, args } = scopeSql(within);
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM files WHERE state = 'pending'${sql}`).get(...args) as { n: number }).n);
  }

  /** Nombre de fichiers `pending` modifiés après `maxMtime` (ms) : ceux que `pending(limit, maxMtime)` écarte. */
  countTooRecent(maxMtime: number, within?: string[]): number {
    const { sql, args } = scopeSql(within);
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM files WHERE state = 'pending' AND mtime > ? AND written_by_us IS NOT 1${sql}`).get(maxMtime, ...args) as { n: number }).n);
  }

  /** Enregistre le verdict ; sans effet si la ligne n'est plus `pending` (ignorée ou supprimée entre-temps). */
  resolve(results: Map<string, IndexResult>, fmtHash: string): void {
    const upd = this.db.prepare(
      `UPDATE files SET state = ?, destination = ?, match_json = ?, message = ?, fmt_hash = ?, checked_at = ?, original_language = ?
       WHERE path = ? AND state = 'pending'`,
    );
    const at = this.now();
    this.tx(() => {
      for (const [p, r] of results) {
        upd.run(r.state, r.destination ?? null, r.match ? JSON.stringify(r.match) : null, r.message ?? null, fmtHash, at, r.originalLanguage ?? null, p);
      }
    });
    this.markDuplicates();
  }

  /**
   * Bibliothèque vue par carte : un groupe par (fournisseur, id, dossier), tous états confondus sauf ignoré. Un dossier du NAS = une carte,
   * même si deux dossiers sont associés au même titre. `folder` : voir `cardFolder` ; `lowest` : le plus faible score de confiance.
   * shortcut: relit toutes les lignes appariées à chaque appel (quelques ms pour ~10 000 fichiers) ; à matérialiser au-delà.
   */
  groups(): LibraryGroup[] {
    const rows = this.db.prepare("SELECT path, state, match_json FROM files WHERE match_json IS NOT NULL AND state != 'ignored' ORDER BY path").all() as unknown as Pick<Row, 'path' | 'state' | 'match_json'>[];
    const out = new Map<string, LibraryGroup>();
    for (const r of rows) {
      const m = JSON.parse(r.match_json!) as NonNullable<PlanItem['match']>;
      const card = cardFolder(r.path);
      const key = [m.provider, m.id, card.folder].join('\0');
      const g = out.get(key);
      if (!g) out.set(key, { ...m, ...card, files: 1, lowest: m.score, states: { [r.state]: 1 } });
      else {
        g.files++;
        g.lowest = Math.min(g.lowest, m.score);
        g.states[r.state] = (g.states[r.state] ?? 0) + 1;
      }
    }
    return [...out.values()];
  }

  /** Chemins des fichiers (hors ignorés) d'une carte (fournisseur, id, dossier) : de quoi re-planifier toute la carte. */
  groupFiles(provider: string, id: string, folder: string): string[] {
    return this.groupDetails(provider, id, folder).map((f) => f.path);
  }

  /** Fichiers (hors ignorés) d'une carte avec leur état : page détail du titre. `tracks` : pistes à retirer, null = pas encore sondé. */
  groupDetails(provider: string, id: string, folder: string): { path: string; size: number; state: IndexState; destination: string | null; tracks: number | null }[] {
    const { sql, args } = scopeSql(folder);
    const rows = this.db
      .prepare(`SELECT path, size, state, destination, tracks_to_remove AS tracks, match_json FROM files WHERE match_json IS NOT NULL AND state != 'ignored'${sql} ORDER BY path`)
      .all(...args) as unknown as (Row & { tracks: number | null })[];
    return rows
      .filter((r) => {
        const m = JSON.parse(r.match_json!) as NonNullable<PlanItem['match']>;
        return m.provider === provider && m.id === id && cardFolder(r.path).folder === folder; // `folder` doit être une carte, pas une bibliothèque
      })
      .map((r) => ({ path: r.path, size: r.size, state: r.state, destination: r.destination, tracks: r.tracks }));
  }

  /**
   * Association de série la plus fréquente des fichiers déjà vérifiés d'une carte (score >= seuil) : le verrou qui évite
   * que deux épisodes d'un même dossier soient associés à des séries différentes. À égalité, la première par chemin.
   */
  folderMatch(folder: string): ScoredMatch | undefined {
    const { sql, args } = scopeSql(folder);
    const rows = this.db
      .prepare(`SELECT path, match_json FROM files WHERE match_json IS NOT NULL AND state IN ('ok', 'to_rename', 'conflict', 'duplicate')${sql} ORDER BY path`)
      .all(...args) as unknown as Pick<Row, 'path' | 'match_json'>[];
    const counts = new Map<string, { match: NonNullable<PlanItem['match']>; n: number }>();
    for (const r of rows) {
      const m = JSON.parse(r.match_json!) as NonNullable<PlanItem['match']>;
      if (m.type !== 'series' || m.score < REVIEW_THRESHOLD || cardFolder(r.path).folder !== folder) continue;
      const key = `${m.provider}\0${m.id}`;
      const c = counts.get(key);
      if (c) c.n++;
      else counts.set(key, { match: m, n: 1 });
    }
    let best: { match: NonNullable<PlanItem['match']>; n: number } | undefined;
    for (const c of counts.values()) if (!best || c.n > best.n) best = c; // Map garde l'ordre d'insertion = ordre des chemins
    if (!best) return undefined;
    const { provider, id, title, year, score } = best.match;
    return { provider, id, title, ...(year !== undefined ? { year } : {}), type: 'series', score };
  }

  /**
   * Association choisie à la main : remplace le verdict des fichiers déjà indexés (hors ignorés), même s'ils ne sont plus `pending`.
   * Avec `choice`, elle est aussi mémorisée pour ces fichiers (remplace la précédente) : voir `choices`.
   */
  setChoice(results: Map<string, IndexResult>, choice?: MediaMatch): void {
    const upd = this.db.prepare(
      "UPDATE files SET state = ?, destination = ?, match_json = ?, message = ?, checked_at = ?, original_language = ? WHERE path = ? AND state != 'ignored'",
    );
    const keep = this.db.prepare("INSERT OR REPLACE INTO manual_matches (path, choice_json) SELECT path, ? FROM files WHERE path = ? AND state != 'ignored'");
    // Seuls les champs d'une association sont gardés : la requête peut porter la fiche complète (affiche, résumé).
    const json = choice
      ? JSON.stringify({
          provider: choice.provider,
          id: choice.id,
          title: choice.title,
          type: choice.type,
          ...(choice.year !== undefined && { year: choice.year }),
          ...(choice.originalLanguage && { originalLanguage: choice.originalLanguage }),
        })
      : undefined;
    const at = this.now();
    this.tx(() => {
      for (const [p, r] of results) {
        upd.run(r.state, r.destination ?? null, r.match ? JSON.stringify(r.match) : null, r.message ?? null, at, r.originalLanguage ?? null, p);
        if (json) keep.run(json, p);
      }
    });
    this.markDuplicates();
  }

  /** Associations manuelles mémorisées de ces chemins (ceux sans choix sont absents). */
  choices(paths: string[]): Map<string, MediaMatch> {
    const get = this.db.prepare('SELECT choice_json FROM manual_matches WHERE path = ?');
    const out = new Map<string, MediaMatch>();
    for (const p of paths) {
      const row = get.get(p) as { choice_json: string } | undefined;
      if (row) out.set(p, JSON.parse(row.choice_json) as MediaMatch);
    }
    return out;
  }

  /** Après un renommage réussi : le choix suit le fichier. Celui déjà posé sur la destination est écrasé (ou effacé si la source n'en a pas). */
  moveChoices(ops: { from: string; to: string }[]): void {
    const del = this.db.prepare('DELETE FROM manual_matches WHERE path = ?');
    const move = this.db.prepare('UPDATE manual_matches SET path = ? WHERE path = ?');
    this.tx(() => {
      for (const { from, to } of ops) {
        if (from === to) continue;
        del.run(to);
        move.run(to, from);
      }
    });
  }

  /** Fichiers qui revendiquent une destination (ok, to_rename, conflict, duplicate), groupés par `claimKey`, triés par chemin. */
  private claims(): Map<string, Claim[]> {
    const groups = new Map<string, Claim[]>();
    const rows = this.db
      .prepare("SELECT path, state, destination, message FROM files WHERE destination IS NOT NULL AND state IN ('ok', 'to_rename', 'conflict', 'duplicate') ORDER BY path")
      .all() as unknown as (Claim & { destination: string })[];
    for (const r of rows) {
      const key = claimKey(r.destination);
      const group = groups.get(key);
      if (group) group.push(r);
      else groups.set(key, [r]);
    }
    return groups;
  }

  /**
   * Recalcule les doublons sur tout l'index : dans un groupe de plusieurs fichiers qui revendiquent la même destination,
   * le premier fichier déjà bien nommé (`ok`) reste tel quel, tous les autres passent `duplicate` ; sans `ok`, tous le deviennent.
   * Un `duplicate` dont le groupe s'est dissous (autre fichier ignoré, renommé, supprimé) repasse `pending` : il est re-vérifié au prochain lot.
   * shortcut: relit toutes les lignes revendiquantes à chaque appel (~10 000 lignes = quelques ms) ; ajouter une colonne de clé indexée au-delà du million.
   */
  markDuplicates(): void {
    const mark = this.db.prepare("UPDATE files SET state = 'duplicate', message = ? WHERE path = ?");
    const free = this.db.prepare("UPDATE files SET state = 'pending', destination = NULL, match_json = NULL, message = NULL WHERE path = ?");
    this.tx(() => {
      for (const group of this.claims().values()) {
        if (group.length < 2) {
          for (const r of group) if (r.state === 'duplicate') free.run(r.path);
          continue;
        }
        const keeper = group.find((r) => r.state === 'ok');
        for (const r of group) {
          if (r === keeper) continue;
          const message = `Même destination que ${(keeper ?? group.find((o) => o !== r))!.path}`;
          if (r.state !== 'duplicate' || r.message !== message) mark.run(message, r.path);
        }
      }
    });
  }

  /** Supprime les lignes dont le chemin n'est pas dans `seen` ; renvoie leur nombre. `within` (scan ciblé) : jamais celles hors de ces dossiers ou fichiers, que le scan n'a pas parcourus. */
  purge(seen: Set<string>, within?: string[]): number {
    const del = this.db.prepare('DELETE FROM files WHERE path = ?');
    const delChoice = this.db.prepare('DELETE FROM manual_matches WHERE path = ?');
    const { sql, args } = scopeSql(within);
    let n = 0;
    this.tx(() => {
      for (const r of this.db.prepare(`SELECT path FROM files WHERE 1 = 1${sql}`).all(...args)) {
        if (seen.has(r.path as string)) continue;
        n += Number(del.run(r.path as string).changes);
        delChoice.run(r.path as string); // le choix manuel d'un fichier disparu n'a plus de raison d'être
      }
    });
    if (n > 0) this.markDuplicates();
    return n;
  }

  /** Oublie ces chemins (ex. après un renommage) : le prochain scan les revoit comme nouveaux. */
  forget(paths: string[]): void {
    const del = this.db.prepare('DELETE FROM files WHERE path = ?');
    this.tx(() => {
      for (const p of paths) del.run(p);
    });
    this.markDuplicates();
  }

  /** Nouvelle taille et date d'un fichier réécrit sous le même nom (retrait de pistes) : son verdict reste valable, il n'est pas revérifié auprès des fournisseurs ; plus aucune piste à retirer. */
  restat(path: string, size: number, mtimeMs: number): void {
    this.db
      .prepare('UPDATE files SET size = ?, mtime = ?, tracks_to_remove = 0, probed_at = ?, probe_detection = ?, written_by_us = 1 WHERE path = ?')
      .run(size, Math.floor(mtimeMs), this.now(), DETECTION_VERSION, path);
  }

  /** Vrai si taille et date (ms) sont exactement celles que MediaForge a écrites au retrait de pistes : la garde d'âge ne s'applique pas. */
  isOurWrite(path: string, size: number, mtimeMs: number): boolean {
    return this.db.prepare('SELECT 1 FROM files WHERE path = ? AND size = ? AND mtime = ? AND written_by_us = 1').get(path, size, Math.floor(mtimeMs)) !== undefined;
  }

  /**
   * Après un renommage réussi : la ligne de la source devient celle de la destination (sans nouveau scan). Destination = celle prévue par le plan -> `ok` ;
   * annulation (même dossier que la destination mémorisée) -> `to_rename` vers cette destination ; autre cas -> `pending` (re-vérifié au scan). Une source absente de l'index n'invente rien.
   */
  moveRows(ops: { from: string; to: string }[]): void {
    const del = this.db.prepare('DELETE FROM files WHERE path = ?');
    const get = this.db.prepare('SELECT state, destination FROM files WHERE path = ?');
    const move = this.db.prepare('UPDATE files SET path = ?, state = ?, message = NULL WHERE path = ?');
    const reset = this.db.prepare("UPDATE files SET path = ?, state = 'pending', destination = NULL, match_json = NULL, message = NULL WHERE path = ?");
    this.tx(() => {
      for (const { from, to } of ops) {
        if (from === to) continue;
        del.run(to);
        const row = get.get(from) as Pick<Row, 'state' | 'destination'> | undefined;
        if (!row) continue;
        if (row.state === 'ignored') move.run(to, 'ignored', from);
        else if (row.destination === to) move.run(to, 'ok', from);
        else if (row.destination && (row.state === 'ok' || row.state === 'to_rename') && path.posix.dirname(row.destination) === path.posix.dirname(to)) move.run(to, 'to_rename', from);
        else reset.run(to, from);
      }
    });
    this.markDuplicates();
  }

  /** Fichiers jamais sondés, ou sondés avec une autre version de la règle de détection. */
  private static readonly UNPROBED = 'probed_at IS NULL OR probe_detection IS NOT ?';

  /** Fichiers à sonder, au plus `limit` : seulement les vérifiés (pas `pending`), la VO n'étant connue qu'ensuite. */
  unprobed(limit: number, within?: string[]): { path: string; originalLanguage: string | null }[] {
    const { sql, args } = scopeSql(within);
    return this.db
      .prepare(`SELECT path, original_language AS originalLanguage FROM files WHERE state != 'pending' AND (${LibraryIndex.UNPROBED})${sql} ORDER BY path LIMIT ?`)
      .all(DETECTION_VERSION, ...args, limit) as never;
  }

  /** Mémorise le nombre de pistes à retirer (`null` : sonde en échec, non retentée avant modification du fichier). Ne touche ni la taille ni la date de la ligne : un fichier modifié depuis le scan reste à re-vérifier. */
  setProbe(path: string, tracks: number | null, at: number = this.now()): void {
    this.db.prepare('UPDATE files SET tracks_to_remove = ?, probed_at = ?, probe_detection = ? WHERE path = ?').run(tracks, at, DETECTION_VERSION, path);
  }

  probeInfo(path: string): { size: number; mtime: number; probedAt: number | null; detection: number | null } | undefined {
    return this.db.prepare('SELECT size, mtime, probed_at AS probedAt, probe_detection AS detection FROM files WHERE path = ?').get(path) as never;
  }

  /** Chemins de tous les fichiers à nettoyer, par ordre alphabétique ; `prefix` : seulement sous ce dossier (ou ce fichier). */
  cleanPaths(prefix?: string): string[] {
    const { sql, args } = scopeSql(prefix);
    return this.db.prepare(`SELECT path FROM files WHERE tracks_to_remove > 0${sql} ORDER BY path`).all(...args).map((r) => r.path as string);
  }

  /** Une page de fichiers à nettoyer, triée par chemin ; `next` : dernier chemin de la page s'il en reste. `prefix` : seulement sous ce dossier (ou ce fichier). */
  listClean(cursor: string | undefined, limit: number, prefix?: string): { items: CleanItem[]; next: string | null } {
    const { sql, args } = scopeSql(prefix);
    const rows = this.db
      .prepare(`SELECT path, size, mtime, tracks_to_remove AS tracks, probed_at AS probedAt FROM files WHERE tracks_to_remove > 0 AND path > ?${sql} ORDER BY path LIMIT ?`)
      .all(cursor ?? '', ...args, limit + 1) as unknown as CleanItem[];
    const items = rows.slice(0, limit);
    return { items, next: rows.length > limit ? items[limit - 1]!.path : null };
  }

  /** `unprobed` : fichiers sans sonde à jour ; avec `eligible`, seulement ceux que le scan peut sonder (déjà vérifiés) ; `within` : seulement sous ces dossiers ou fichiers. */
  cleanCounts(eligible = false, within?: string | string[]): { files: number; tracks: number; bytes: number; unprobed: number } {
    const scope = scopeSql(within);
    const clean = this.db
      .prepare(`SELECT COUNT(*) AS files, COALESCE(SUM(tracks_to_remove), 0) AS tracks, COALESCE(SUM(size), 0) AS bytes FROM files WHERE tracks_to_remove > 0${scope.sql}`)
      .get(...scope.args) as Record<string, number>;
    const un = this.db.prepare(`SELECT COUNT(*) AS n FROM files WHERE ${eligible ? "state != 'pending' AND " : ''}(${LibraryIndex.UNPROBED})${scope.sql}`).get(DETECTION_VERSION, ...scope.args) as { n: number };
    return { files: Number(clean.files), tracks: Number(clean.tracks), bytes: Number(clean.bytes), unprobed: Number(un.n) };
  }

  /** Remplace les erreurs de ce type par celles du dernier lot (liste vide : les efface). */
  replaceErrors(kind: ErrorKind, errors: { path: string; message: string }[]): void {
    const ins = this.db.prepare('INSERT OR REPLACE INTO batch_errors (kind, path, message, at) VALUES (?, ?, ?, ?)');
    const at = this.now();
    this.tx(() => {
      this.db.prepare('DELETE FROM batch_errors WHERE kind = ?').run(kind);
      for (const e of errors) ins.run(kind, e.path, e.message, at);
    });
  }

  addError(kind: ErrorKind, path: string, message: string): void {
    this.db.prepare('INSERT OR REPLACE INTO batch_errors (kind, path, message, at) VALUES (?, ?, ?, ?)').run(kind, path, message, this.now());
  }

  listErrors(kind?: ErrorKind): BatchError[] {
    return this.db.prepare(`SELECT kind, path, message, at FROM batch_errors ${kind ? 'WHERE kind = ?' : ''} ORDER BY kind, path`).all(...(kind ? [kind] : [])) as unknown as BatchError[];
  }

  /** Écarte les erreurs (d'un type, ou toutes) ; renvoie leur nombre. */
  dismissErrors(kind?: ErrorKind): number {
    return Number(this.db.prepare(`DELETE FROM batch_errors ${kind ? 'WHERE kind = ?' : ''}`).run(...(kind ? [kind] : [])).changes);
  }

  errorCounts(): Record<ErrorKind, number> {
    const out: Record<ErrorKind, number> = { strip: 0, rename: 0 };
    for (const r of this.db.prepare('SELECT kind, COUNT(*) AS n FROM batch_errors GROUP BY kind').all()) out[r.kind as ErrorKind] = Number(r.n);
    return out;
  }

  /** (Dés)ignore des fichiers indexés ; renvoie le nombre de lignes modifiées. Les chemins inconnus sont sans effet. */
  setIgnored(paths: string[], ignored: boolean): number {
    const upd = this.db.prepare(
      ignored
        ? "UPDATE files SET state = 'ignored' WHERE path = ? AND state != 'ignored'"
        : "UPDATE files SET state = 'pending', destination = NULL, match_json = NULL, message = NULL WHERE path = ? AND state = 'ignored'",
    );
    const changed = this.tx(() => paths.reduce((n, p) => n + Number(upd.run(p).changes), 0));
    if (changed > 0) this.markDuplicates(); // un doublon ignoré (ou revenu) change son groupe
    return changed;
  }

  counts(): Record<IndexState, number> {
    const out = Object.fromEntries(INDEX_STATES.map((s) => [s, 0])) as Record<IndexState, number>;
    for (const r of this.db.prepare('SELECT state, COUNT(*) AS n FROM files GROUP BY state').all()) {
      out[r.state as IndexState] = Number(r.n);
    }
    return out;
  }

  /** Une page triée par chemin ; `next` est le dernier chemin de la page s'il en reste. Les `duplicate` portent `duplicateOf` : les autres fichiers de leur groupe. `prefix` : seulement sous ce dossier (ou ce fichier). */
  list(
    state: 'to_rename' | 'no_match' | 'conflict' | 'duplicate' | 'ignored',
    cursor: string | undefined,
    limit: number,
    prefix?: string,
  ): { items: PlanItem[]; next: string | null } {
    const { sql, args } = scopeSql(prefix);
    const rows = this.db
      .prepare(`SELECT * FROM files WHERE state = ? AND path > ?${sql} ORDER BY path LIMIT ?`)
      .all(state, cursor ?? '', ...args, limit + 1) as unknown as Row[];
    const page = rows.slice(0, limit);
    const groups = state === 'duplicate' && page.length > 0 ? this.claims() : undefined;
    const items = page.map((r): PlanItem => {
      if (r.state === 'ignored') return { source: r.path, status: 'ignored' };
      const match = r.match_json ? (JSON.parse(r.match_json) as NonNullable<PlanItem['match']>) : undefined;
      const status: PlanItem['status'] =
        r.state === 'to_rename' ? ((match?.score ?? 0) >= REVIEW_THRESHOLD ? 'ready' : 'review') : r.state === 'no_match' ? 'no-match' : (r.state as 'conflict' | 'duplicate');
      return {
        source: r.path,
        status,
        ...(r.destination ? { destination: r.destination } : {}),
        ...(r.message ? { message: r.message } : {}),
        ...(match ? { match } : {}),
        ...(groups && r.destination
          ? { duplicateOf: (groups.get(claimKey(r.destination)) ?? []).filter((o) => o.path !== r.path).map((o) => o.path) }
          : {}),
      };
    });
    return { items, next: rows.length > limit ? page[page.length - 1]!.path : null };
  }
}
