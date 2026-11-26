import type { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { LibraryEntry } from '../core/library.js';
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
}

/** Destination sans extension vidéo ni casse : `Films/X (2020).mkv` et `films/x (2020).MP4` revendiquent le même film. */
const claimKey = (destination: string): string => {
  const ext = path.posix.extname(destination);
  return (VIDEO_EXTENSIONS.has(ext.slice(1).toLowerCase()) ? destination.slice(0, -ext.length) : destination).toLowerCase();
};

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
       ON CONFLICT (path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, state = 'pending',
         destination = NULL, match_json = NULL, message = NULL`,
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

  /** Chemins à (re)vérifier, au plus `limit`, par ordre alphabétique ; ceux modifiés après `maxMtime` (ms) sont écartés (trop récents). */
  pending(limit: number, maxMtime = Number.MAX_SAFE_INTEGER): string[] {
    const rows = this.db.prepare("SELECT path FROM files WHERE state = 'pending' AND mtime <= ? ORDER BY path LIMIT ?").all(maxMtime, limit);
    return rows.map((r) => r.path as string);
  }

  /** Nombre de fichiers `pending` modifiés après `maxMtime` (ms) : ceux que `pending(limit, maxMtime)` écarte. */
  countTooRecent(maxMtime: number): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM files WHERE state = 'pending' AND mtime > ?").get(maxMtime) as { n: number }).n);
  }

  /** Enregistre le verdict ; sans effet si la ligne n'est plus `pending` (ignorée ou supprimée entre-temps). */
  resolve(results: Map<string, IndexResult>, fmtHash: string): void {
    const upd = this.db.prepare(
      `UPDATE files SET state = ?, destination = ?, match_json = ?, message = ?, fmt_hash = ?, checked_at = ?
       WHERE path = ? AND state = 'pending'`,
    );
    const at = this.now();
    this.tx(() => {
      for (const [p, r] of results) {
        upd.run(r.state, r.destination ?? null, r.match ? JSON.stringify(r.match) : null, r.message ?? null, fmtHash, at, p);
      }
    });
    this.markDuplicates();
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

  /** Supprime les lignes dont le chemin n'est pas dans `seen` ; renvoie leur nombre. */
  purge(seen: Set<string>): number {
    const del = this.db.prepare('DELETE FROM files WHERE path = ?');
    let n = 0;
    this.tx(() => {
      for (const r of this.db.prepare('SELECT path FROM files').all()) {
        if (!seen.has(r.path as string)) n += Number(del.run(r.path as string).changes);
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

  /** Nouvelle taille et date d'un fichier réécrit sous le même nom (retrait de pistes) : son verdict reste valable, il n'est pas revérifié auprès des fournisseurs. */
  restat(path: string, size: number, mtimeMs: number): void {
    this.db.prepare('UPDATE files SET size = ?, mtime = ? WHERE path = ?').run(size, Math.floor(mtimeMs), path);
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

  /** Une page triée par chemin ; `next` est le dernier chemin de la page s'il en reste. Les `duplicate` portent `duplicateOf` : les autres fichiers de leur groupe. */
  list(
    state: 'to_rename' | 'no_match' | 'conflict' | 'duplicate' | 'ignored',
    cursor: string | undefined,
    limit: number,
  ): { items: PlanItem[]; next: string | null } {
    const rows = this.db
      .prepare('SELECT * FROM files WHERE state = ? AND path > ? ORDER BY path LIMIT ?')
      .all(state, cursor ?? '', limit + 1) as unknown as Row[];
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
