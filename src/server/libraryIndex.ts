import type { DatabaseSync } from 'node:sqlite';
import type { LibraryEntry } from '../core/library.js';
import { REVIEW_THRESHOLD, type PlanItem } from './planService.js';

export const INDEX_STATES = ['pending', 'ok', 'to_rename', 'no_match', 'conflict', 'ignored'] as const;
export type IndexState = (typeof INDEX_STATES)[number];

export interface IndexResult {
  state: Exclude<IndexState, 'pending' | 'ignored'>;
  destination?: string | undefined;
  match?: PlanItem['match'] | undefined;
  message?: string | undefined;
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
    this.tx(() => {
      for (const e of entries) {
        const size = e.size ?? 0;
        const mtime = Math.floor(e.mtimeMs ?? 0);
        const row = get.get(e.path) as Pick<Row, 'size' | 'mtime' | 'state' | 'fmt_hash'> | undefined;
        const same =
          row?.size === size &&
          row.mtime === mtime &&
          (row.state === 'ignored' || (row.state !== 'pending' && row.fmt_hash === fmtHash));
        if (!same) upsert.run(e.path, size, mtime);
      }
    });
  }

  /** Chemins à (re)vérifier, au plus `limit`, par ordre alphabétique. */
  pending(limit: number): string[] {
    const rows = this.db.prepare("SELECT path FROM files WHERE state = 'pending' ORDER BY path LIMIT ?").all(limit);
    return rows.map((r) => r.path as string);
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
    return n;
  }

  /** Oublie ces chemins (ex. après un renommage) : le prochain scan les revoit comme nouveaux. */
  forget(paths: string[]): void {
    const del = this.db.prepare('DELETE FROM files WHERE path = ?');
    this.tx(() => {
      for (const p of paths) del.run(p);
    });
  }

  /** (Dés)ignore des fichiers indexés ; renvoie le nombre de lignes modifiées. Les chemins inconnus sont sans effet. */
  setIgnored(paths: string[], ignored: boolean): number {
    const upd = this.db.prepare(
      ignored
        ? "UPDATE files SET state = 'ignored' WHERE path = ? AND state != 'ignored'"
        : "UPDATE files SET state = 'pending', destination = NULL, match_json = NULL, message = NULL WHERE path = ? AND state = 'ignored'",
    );
    return this.tx(() => paths.reduce((n, p) => n + Number(upd.run(p).changes), 0));
  }

  counts(): Record<IndexState, number> {
    const out = Object.fromEntries(INDEX_STATES.map((s) => [s, 0])) as Record<IndexState, number>;
    for (const r of this.db.prepare('SELECT state, COUNT(*) AS n FROM files GROUP BY state').all()) {
      out[r.state as IndexState] = Number(r.n);
    }
    return out;
  }

  /** Une page triée par chemin ; `next` est le dernier chemin de la page s'il en reste. */
  list(state: 'to_rename' | 'no_match' | 'conflict' | 'ignored', cursor: string | undefined, limit: number): { items: PlanItem[]; next: string | null } {
    const rows = this.db
      .prepare('SELECT * FROM files WHERE state = ? AND path > ? ORDER BY path LIMIT ?')
      .all(state, cursor ?? '', limit + 1) as unknown as Row[];
    const page = rows.slice(0, limit);
    const items = page.map((r): PlanItem => {
      if (r.state === 'ignored') return { source: r.path, status: 'ignored' };
      const match = r.match_json ? (JSON.parse(r.match_json) as NonNullable<PlanItem['match']>) : undefined;
      return {
        source: r.path,
        status:
          r.state === 'to_rename' ? ((match?.score ?? 0) >= REVIEW_THRESHOLD ? 'ready' : 'review') : r.state === 'conflict' ? 'conflict' : 'no-match',
        ...(r.destination ? { destination: r.destination } : {}),
        ...(r.message ? { message: r.message } : {}),
        ...(match ? { match } : {}),
      };
    });
    return { items, next: rows.length > limit ? page[page.length - 1]!.path : null };
  }
}
