import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { EpisodeDetails } from '../api/provider.js';
import type { ProviderRegistry } from '../api/registry.js';
import type { Config } from '../config/env.js';
import { LibraryPathError, MAX_SCAN_LIMIT, resolveInRoot, scanVideos } from '../core/library.js';
import type { ScoredMatch } from '../core/matcher.js';
import type { ParsedMedia } from '../core/types.js';
import { matchFilename, type Logger, type SearchCache } from './matchService.js';

export const MAX_ROWS = 100_000;
/** Lignes renvoyées au plus par `snapshot` ; le client reprend avec `nextSeq`. */
export const PAGE_CAP = 5000;

export interface AnalysisItem {
  /** 1-based, croissant ; sert de curseur `after`. */
  seq: number;
  path: string;
  mtimeMs: number | null;
  size: number | null;
  parsed: ParsedMedia | null;
  provider: string | null;
  matches: ScoredMatch[];
  episodes: EpisodeDetails[];
  error: string | null;
}

export interface AnalysisInput {
  /** Dossier relatif à MEDIA_ROOT, scanné récursivement. */
  dir?: string;
  /** Fichiers relatifs à MEDIA_ROOT (déjà validés par l'appelant). */
  paths?: string[];
  provider?: string;
}

/**
 * Analyse en arrière-plan (nom -> correspondance) d'un dossier ou d'une liste de fichiers, un fichier à la fois.
 * Un seul job à la fois ; l'état survit aux rechargements de page. Ne renomme jamais rien.
 */
export class AnalysisJob {
  // shortcut: état et résultats en mémoire, perdus au redémarrage du conteneur ; persister dans SQLite si l'UI doit survivre à un redémarrage.
  private rows: AnalysisItem[] = [];
  private current: Promise<void> | undefined;
  private stopRequested = false;
  private closed = false;
  private scanning = false;
  private total = 0;
  private done = 0;
  private error: string | null = null;
  // Preuve de vie pour l'UI : fichier en cours et horodatages (ms epoch).
  private currentFile: string | null = null;
  private startedAt: number | null = null;
  private updatedAt: number | null = null;
  private finishedAt: number | null = null;

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly config: Pick<Config, 'mediaRoot' | 'maxScanDepth'>,
    private readonly log: Logger,
  ) {}

  /** Lance le job ; `false` si un job tourne déjà (ou si le serveur s'arrête). Remplace les résultats précédents. */
  start(input: AnalysisInput): boolean {
    if (this.current || this.closed) return false;
    this.rows = [];
    this.stopRequested = false;
    this.scanning = false;
    this.total = 0;
    this.done = 0;
    this.error = null;
    this.currentFile = null;
    this.startedAt = this.updatedAt = Date.now();
    this.finishedAt = null;
    this.current = this.run(input).finally(() => {
      this.current = undefined;
    });
    return true;
  }

  /** Demande l'arrêt après le fichier en cours ; `true` si un job tournait. */
  stop(): boolean {
    if (!this.current) return false;
    this.stopRequested = true;
    return true;
  }

  idle(): Promise<void> {
    return this.current ?? Promise.resolve();
  }

  /** Arrête le job et attend sa fin (à appeler avant de fermer la base). */
  async shutdown(): Promise<void> {
    this.closed = true;
    this.stop();
    await this.idle();
  }

  snapshot(after = 0) {
    const items = this.rows.slice(after, after + PAGE_CAP);
    return {
      running: this.current !== undefined,
      stopped: this.stopRequested,
      total: this.total,
      done: this.done,
      scanning: this.scanning,
      error: this.error,
      current: this.currentFile,
      startedAt: this.startedAt,
      updatedAt: this.updatedAt,
      finishedAt: this.finishedAt,
      // Borné : un `after` périmé (nouveau job, moins de lignes) ne doit pas dépasser la fin.
      nextSeq: Math.min(after, this.rows.length) + items.length,
      items,
    };
  }

  private async run({ dir, paths, provider = 'auto' }: AnalysisInput): Promise<void> {
    try {
      let list = paths ?? [];
      if (dir !== undefined) {
        this.scanning = true;
        list = [];
        let cursor: string | undefined;
        do {
          if (this.stopRequested) return;
          const page = await scanVideos(this.config.mediaRoot, dir, { cursor, limit: MAX_SCAN_LIMIT, maxDepth: this.config.maxScanDepth });
          for (const f of page.files) list.push(f.path);
          this.updatedAt = Date.now();
          cursor = page.next ?? undefined;
        } while (cursor && list.length < MAX_ROWS);
        this.scanning = false;
        if (cursor) this.error = `Limite de ${MAX_ROWS} fichiers atteinte : le reste du dossier est ignoré.`;
      }
      if (list.length > MAX_ROWS) {
        list = list.slice(0, MAX_ROWS);
        this.error = `Limite de ${MAX_ROWS} fichiers atteinte : le reste est ignoré.`;
      }
      this.total = list.length;
      const cache: SearchCache = new Map();
      for (const p of list) {
        if (this.stopRequested) break;
        this.currentFile = p;
        this.updatedAt = Date.now();
        this.rows.push({ seq: this.rows.length + 1, ...(await this.analyse(p, provider, cache)) });
        this.done++;
      }
    } catch (err) {
      // Les erreurs fs (ENOTDIR, EACCES…) portent un chemin absolu du serveur : seul le message de LibraryPathError est exposable.
      this.error = err instanceof LibraryPathError ? err.message : "Échec de l'analyse.";
      this.log.warn({ err }, "Échec de l'analyse en arrière-plan");
    } finally {
      this.scanning = false;
      this.currentFile = null;
      this.finishedAt = this.updatedAt = Date.now();
    }
  }

  private async analyse(file: string, requested: string, cache: SearchCache): Promise<Omit<AnalysisItem, 'seq'>> {
    let mtimeMs: number | null = null;
    let size: number | null = null;
    try {
      const st = await stat((await resolveInRoot(this.config.mediaRoot, file)).abs);
      ({ mtimeMs, size } = st);
    } catch {
      // Fichier disparu ou illisible : la ligne est quand même analysée par son nom.
    }
    try {
      const { error, parsed, provider, matches, episodes } = await matchFilename(this.registry, path.posix.basename(file), requested, this.log, cache);
      return { path: file, mtimeMs, size, parsed, provider, matches: matches.slice(0, 5), episodes: episodes.slice(0, 1), error: error?.message ?? null };
    } catch (err) {
      this.log.warn({ err, file }, 'Analyse en erreur');
      return { path: file, mtimeMs, size, parsed: null, provider: null, matches: [], episodes: [], error: err instanceof Error ? err.message : String(err) };
    }
  }
}
