import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Cache clé/valeur persistant (SQLite). `file` peut être ':memory:' ; `now` est injectable pour les tests. */
export class ApiCache {
  /** Connexion partagée avec l'index de la bibliothèque (même fichier). */
  readonly db: DatabaseSync;

  constructor(
    file: string,
    private readonly now: () => number = Date.now,
  ) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS api_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL)',
    );
    this.db.prepare('DELETE FROM api_cache WHERE expires_at <= ?').run(this.now());
  }

  /** `undefined` si absent ou expiré. */
  get(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM api_cache WHERE key = ? AND expires_at > ?').get(key, this.now());
    return row?.value as string | undefined;
  }

  set(key: string, value: string, ttlMs: number): void {
    this.db
      .prepare('INSERT OR REPLACE INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)')
      .run(key, value, this.now() + ttlMs);
  }

  /** Vide le cache ; renvoie le nombre d'entrées supprimées. */
  clear(): number {
    return Number(this.db.prepare('DELETE FROM api_cache').run().changes);
  }

  close(): void {
    this.db.close();
  }
}
