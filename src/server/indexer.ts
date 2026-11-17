import { createHash } from 'node:crypto';
import type { ProviderRegistry } from '../api/registry.js';
import type { Config } from '../config/env.js';
import { scanVideos } from '../core/library.js';
import type { IndexResult, LibraryIndex } from './libraryIndex.js';
import type { Logger } from './matchService.js';
import { planFiles, REVIEW_THRESHOLD, type PlanItem } from './planService.js';

const FIRST_RUN_DELAY_MS = 10_000;

export interface IndexerLog extends Logger {
  error(obj: object, msg?: string): void;
}

/** Verdict d'index pour un élément de plan. Un fichier n'est « ok » (liste blanche) que si le nom est déjà le bon ET la correspondance sûre. */
function toResult(item: PlanItem): IndexResult {
  const base = { destination: item.destination, match: item.match, message: item.message };
  switch (item.status) {
    case 'unchanged':
      return (item.match?.score ?? 0) >= REVIEW_THRESHOLD
        ? { ...base, state: 'ok' }
        : { ...base, state: 'no_match', message: 'Correspondance trop faible pour valider automatiquement.' };
    case 'ready':
    case 'review':
      return { ...base, state: 'to_rename' };
    case 'conflict':
      return { ...base, state: 'conflict' };
    default:
      return { ...base, state: 'no_match' };
  }
}

/**
 * Parcourt la bibliothèque, tient l'index à jour et vérifie au plus `scanBatch` fichiers nouveaux ou modifiés par run.
 * Un seul run à la fois. Ne renomme jamais rien.
 */
export class Indexer {
  lastRunAt: number | null = null;
  lastError: string | null = null; // ponytail: en mémoire, perdu au redémarrage ; à persister si l'UI en a besoin.
  /** Progression du run en cours (ou du dernier) : phase, fichiers trouvés / à vérifier, horodatages ms epoch. */
  progress: { phase: 'scanning' | 'verifying' | null; found: number; toVerify: number; startedAt: number | null; updatedAt: number | null } = {
    phase: null,
    found: 0,
    toVerify: 0,
    startedAt: null,
    updatedAt: null,
  };
  private current: Promise<void> | undefined;
  private stopped = false;
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly index: LibraryIndex,
    private readonly registry: ProviderRegistry,
    private readonly config: Config,
    private readonly log: IndexerLog,
  ) {}

  get running(): boolean {
    return this.current !== undefined;
  }

  /** Lance un run en arrière-plan ; `false` si un run est déjà en cours (ou si l'indexeur est arrêté). */
  start(): boolean {
    if (this.current || this.stopped) return false;
    this.current = this.run().finally(() => {
      this.current = undefined;
    });
    return true;
  }

  /** Résolu quand aucun run n'est en cours. */
  idle(): Promise<void> {
    return this.current ?? Promise.resolve();
  }

  /** Premier run ~10 s après le démarrage, puis toutes les `minutes` ; 0 = désactivé. Timers non bloquants pour l'arrêt du process. */
  schedule(minutes: number): void {
    if (minutes <= 0) return;
    this.timers.push(
      setTimeout(() => this.start(), FIRST_RUN_DELAY_MS).unref(),
      setInterval(() => this.start(), minutes * 60_000).unref(),
    );
  }

  /** Arrête les timers et attend la fin du run en cours (à appeler avant de fermer la base). */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) {
      clearTimeout(t);
      clearInterval(t);
    }
    this.timers = [];
    await this.idle();
  }

  private fmtHash(): string {
    return createHash('sha256').update(JSON.stringify([this.config.movieFormat, this.config.episodeFormat])).digest('hex').slice(0, 16);
  }

  private async run(): Promise<void> {
    this.lastError = null;
    const now = Date.now();
    this.progress = { phase: 'scanning', found: 0, toVerify: 0, startedAt: now, updatedAt: now };
    const { config } = this;
    const fmt = this.fmtHash();
    try {
      // ponytail: les chemins vus sont gardés en mémoire (~100 octets/fichier) ; passer à une table temporaire au-delà du million de fichiers.
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        if (this.stopped) return;
        const page = await scanVideos(config.mediaRoot, '', { cursor, maxDepth: config.maxScanDepth });
        this.index.touch(page.files, fmt);
        for (const f of page.files) seen.add(f.path);
        this.progress.found = seen.size;
        this.progress.updatedAt = Date.now();
        cursor = page.next ?? undefined;
      } while (cursor);
      // Parcours complet. Racine vide = dossier probablement démonté : on ne vide pas l'index.
      if (seen.size > 0) this.index.purge(seen);

      const todo = this.index.pending(config.scanBatch);
      this.progress.phase = 'verifying';
      this.progress.toVerify = todo.length;
      this.progress.updatedAt = Date.now();
      if (todo.length === 0 || this.stopped) return;
      const { items, transient } = await planFiles(this.registry, config, todo, 'auto', this.log);
      const results = new Map<string, IndexResult>();
      for (const item of items) if (!transient.has(item)) results.set(item.source, toResult(item));
      this.index.resolve(results, fmt);
      // Échec passager d'un fournisseur : ces fichiers restent pending (réessayés au prochain run), jamais no_match.
      if (transient.size > 0) this.lastError = `Fournisseur indisponible : ${transient.size} fichier(s) laissé(s) en attente.`;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log.error({ err }, "Échec du scan de l'index");
    } finally {
      this.lastRunAt = Date.now();
      this.progress.phase = null;
      this.progress.updatedAt = this.lastRunAt;
    }
  }
}
