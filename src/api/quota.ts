import type { DatabaseSync } from 'node:sqlite';
import { QuotaExceededError } from './provider.js';

/**
 * Compteur de requêtes réelles par jour UTC, persisté dans SQLite (table à part : `DELETE /api/cache`
 * ne doit pas remettre le compteur à zéro). Sans `db`, le compteur reste en mémoire.
 */
export class DailyQuota {
  private day = '';
  private count = 0;

  constructor(
    private readonly provider: string,
    readonly limit: number,
    private readonly db?: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {
    if (!db) return;
    db.exec('CREATE TABLE IF NOT EXISTS provider_quota (provider TEXT PRIMARY KEY, day TEXT NOT NULL, count INTEGER NOT NULL)');
    const row = db.prepare('SELECT day, count FROM provider_quota WHERE provider = ?').get(provider);
    if (row) {
      this.day = row.day as string;
      this.count = row.count as number;
    }
  }

  /** Requêtes réelles déjà faites aujourd'hui (UTC). */
  used(): number {
    this.rollOver();
    return this.count;
  }

  exhausted(): boolean {
    return this.used() >= this.limit;
  }

  /** Réserve une requête réelle ; lève QuotaExceededError si la limite du jour est atteinte. */
  consume(): string {
    if (this.exhausted()) throw new QuotaExceededError(this.provider, this.limit);
    this.count++;
    this.save();
    return this.day;
  }

  /** Le fournisseur a lui-même signalé le dépassement : pause jusqu'au lendemain. `day` = jour renvoyé par consume() (un refus arrivé après minuit ne doit pas bloquer le nouveau jour). Renvoie l'erreur à lever. */
  exhaust(day: string): QuotaExceededError {
    this.rollOver();
    if (day === this.day) {
      this.count = Math.max(this.count, this.limit);
      this.save();
    }
    return new QuotaExceededError(this.provider, this.limit);
  }

  private rollOver(): void {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (this.day !== today) {
      this.day = today;
      this.count = 0;
    }
  }

  private save(): void {
    try {
      this.db
        ?.prepare('INSERT OR REPLACE INTO provider_quota (provider, day, count) VALUES (?, ?, ?)')
        .run(this.provider, this.day, this.count);
    } catch {
      // Disque plein ou base fermée : le compteur mémoire reste juste jusqu'au prochain redémarrage.
    }
  }
}
