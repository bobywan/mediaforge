import { DatabaseSync } from 'node:sqlite';
import { DETECTION_VERSION, MediaToolError, probeTracks } from '../core/media/probe.js';
import { planStrip } from '../core/media/strip.js';

/**
 * Nombre de pistes à retirer (VFQ audio/sous-titres, audiodescription) par fichier, mémorisé par (chemin, taille, date, version de détection, VO) : un fichier inchangé n'est pas re-sondé par ffprobe.
 * Une ligne d'une autre version de la règle de détection (`DETECTION_VERSION`) est ignorée puis remplacée au re-sondage.
 * Table dans la base partagée de `DATA_DIR` (survit aux redémarrages) ; sans base fournie, une base en mémoire (perdue à l'arrêt).
 * shortcut: les lignes des fichiers disparus ne sont jamais purgées (quelques dizaines d'octets chacune) ; purger avec le scan de l'index si la table grossit.
 */
export class ProbeCache {
  constructor(private readonly db: DatabaseSync = new DatabaseSync(':memory:')) {
    db.exec("CREATE TABLE IF NOT EXISTS probes (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, vfq_tracks INTEGER NOT NULL, detection INTEGER NOT NULL DEFAULT 1, original_language TEXT NOT NULL DEFAULT '')");
    // Migration : une table créée avant la version de détection n'a pas la colonne ; ses lignes valent 1 (règle « audio VFQ seul ») et ne sont plus lues.
    const columns = db.prepare('PRAGMA table_info(probes)').all().map((c) => c.name);
    if (!columns.includes('detection')) db.exec('ALTER TABLE probes ADD COLUMN detection INTEGER NOT NULL DEFAULT 1');
    // Idem pour la VO (le résultat en dépend) : les lignes d'avant valent '' (VO inconnue) et, d'une version de détection plus ancienne, ne sont de toute façon plus lues.
    if (!columns.includes('original_language')) db.exec("ALTER TABLE probes ADD COLUMN original_language TEXT NOT NULL DEFAULT ''");
  }

  /** Pistes à retirer du fichier `rel` (chemin absolu `abs`, taille et date `mtimeMs` déjà lus ; `force` ignore la mémoire et relance ffprobe). Une sonde en échec lève et n'est pas mémorisée (réessayée au scan suivant). */
  async vfqTracks(rel: string, abs: string, size: number, mtimeMs: number, originalLanguage: string | null = null, force = false): Promise<number> {
    const mtime = Math.floor(mtimeMs);
    const vo = originalLanguage ?? '';
    const hit = this.db.prepare('SELECT vfq_tracks FROM probes WHERE path = ? AND size = ? AND mtime = ? AND detection = ? AND original_language = ?').get(rel, size, mtime, DETECTION_VERSION, vo);
    if (hit && !force) return Number(hit.vfq_tracks);
    // 0 si le retrait serait refusé (rien à retirer, ou plus aucun audio après) : sinon le fichier resterait « à nettoyer » sans pouvoir l'être.
    let n = 0;
    try {
      n = planStrip((await probeTracks(abs, originalLanguage)).tracks).removed.length;
    } catch (err) {
      if (!(err instanceof MediaToolError && err.noop)) throw err;
    }
    this.set(rel, size, mtimeMs, n, vo);
    return n;
  }

  /** Après un renommage : la sonde suit le fichier (taille et date inchangées), ffprobe n'est pas relancé. */
  move(from: string, to: string): void {
    this.db.prepare('DELETE FROM probes WHERE path = ?').run(to);
    this.db.prepare('UPDATE probes SET path = ? WHERE path = ?').run(to, from);
  }

  set(rel: string, size: number, mtimeMs: number, vfqTracks: number, originalLanguage = ''): void {
    this.db
      .prepare('INSERT OR REPLACE INTO probes (path, size, mtime, vfq_tracks, detection, original_language) VALUES (?, ?, ?, ?, ?, ?)')
      .run(rel, size, Math.floor(mtimeMs), vfqTracks, DETECTION_VERSION, originalLanguage);
  }
}
