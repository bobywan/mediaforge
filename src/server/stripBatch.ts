import { LibraryPathError } from '../core/library.js';
import { MediaToolError } from '../core/media/probe.js';
import type { StripResult } from '../core/media/strip.js';
import type { LibraryIndex } from './libraryIndex.js';
import type { Logger } from './matchService.js';

export interface BatchItem {
  path: string;
  status: 'pending' | 'running' | 'ok' | 'skipped' | 'error';
  bytesBefore?: number;
  bytesAfter?: number;
  /** Raison d'un `skipped` (rien à retirer, fichier trop récent…) ou d'une `error`. */
  error?: string;
  /** Ce qui a été fait avant le retrait (ex. fichier re-sondé car modifié depuis le scan). */
  note?: string;
}

export interface StripBatchHooks {
  /** Appelé avant chaque retrait ; renvoie un message pour l'élément, ou `undefined`. Ne doit pas lever. */
  prepare?: (rel: string) => Promise<string | undefined>;
  /** Où mémoriser les erreurs du lot (elles survivent au redémarrage). */
  errors?: Pick<LibraryIndex, 'replaceErrors' | 'addError'>;
}

/**
 * Retire les pistes VFQ et d'audiodescription d'une liste de fichiers, un seul remux à la fois, jamais en parallèle. Un seul lot à la fois ;
 * l'état survit aux rechargements de page. `strip` fait tout le travail d'un fichier (garde de chemin, `stripQuebecAudio` et ses garanties).
 */
export class StripBatchJob {
  // shortcut: état en mémoire, perdu au redémarrage (les fichiers déjà traités le restent : un lot relancé les verra « rien à retirer ») ; persister si l'UI doit survivre à un redémarrage.
  private items: BatchItem[] = [];
  private state: 'idle' | 'running' | 'done' | 'cancelled' = 'idle';
  private cancelRequested = false;
  private closed = false;
  private currentFile: string | null = null;
  private runPromise: Promise<void> | undefined;

  constructor(
    private readonly strip: (rel: string) => Promise<StripResult>,
    private readonly log: Logger,
    private readonly hooks: StripBatchHooks = {},
  ) {}

  /** Lance le lot ; `false` si un lot tourne déjà (ou si le serveur s'arrête). Remplace l'état précédent. */
  start(paths: string[]): boolean {
    if (this.runPromise || this.closed) return false;
    this.items = paths.map((path) => ({ path, status: 'pending' }));
    this.state = 'running';
    this.cancelRequested = false;
    this.persist(() => this.hooks.errors?.replaceErrors('strip', []));
    this.runPromise = this.run().finally(() => {
      this.runPromise = undefined;
    });
    return true;
  }

  /** Arrête après le fichier en cours (jamais au milieu d'un remux) ; `true` si un lot tournait. */
  cancel(): boolean {
    if (!this.runPromise) return false;
    this.cancelRequested = true;
    return true;
  }

  idle(): Promise<void> {
    return this.runPromise ?? Promise.resolve();
  }

  /** Arrête le lot après le fichier en cours et attend sa fin (à appeler avant de fermer la base). */
  async shutdown(): Promise<void> {
    this.closed = true;
    this.cancel();
    await this.idle();
  }

  snapshot() {
    let done = 0;
    let failed = 0;
    let bytesSaved = 0;
    for (const i of this.items) {
      if (i.status === 'pending' || i.status === 'running') continue;
      done++;
      if (i.status === 'error') failed++;
      if (i.status === 'ok') bytesSaved += i.bytesBefore! - i.bytesAfter!;
    }
    return { state: this.state, cancelRequested: this.cancelRequested, total: this.items.length, done, failed, current: this.currentFile, bytesSaved, items: this.items };
  }

  /** Une erreur d'enregistrement des erreurs ne doit jamais arrêter le lot. */
  private persist(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.log.warn({ err }, 'Erreurs du lot non enregistrées');
    }
  }

  private async run(): Promise<void> {
    for (const item of this.items) {
      if (this.cancelRequested) {
        this.state = 'cancelled';
        this.currentFile = null;
        return;
      }
      this.currentFile = item.path;
      item.status = 'running';
      try {
        const note = await this.hooks.prepare?.(item.path);
        if (note) item.note = note;
        const r = await this.strip(item.path);
        Object.assign(item, { status: 'ok', bytesBefore: r.bytesBefore, bytesAfter: r.bytesAfter });
      } catch (err) {
        const skipped = err instanceof MediaToolError && (err.noop || err.status === 409);
        item.status = skipped ? 'skipped' : 'error';
        // Seuls les messages des erreurs typées sont exposables (pas de chemin absolu du serveur) ; la cause reste dans les logs.
        item.error = err instanceof MediaToolError || err instanceof LibraryPathError ? err.message : 'Échec du retrait.';
        if (!skipped) {
          this.log.warn({ err, file: item.path }, 'Retrait VFQ / audiodescription en erreur');
          this.persist(() => this.hooks.errors?.addError('strip', item.path, item.error!));
        }
      }
    }
    this.state = 'done';
    this.currentFile = null;
  }
}
