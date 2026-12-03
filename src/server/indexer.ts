import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import type { MediaMatch } from '../api/provider.js';
import type { ProviderRegistry } from '../api/registry.js';
import type { Config } from '../config/env.js';
import { isVideo, LibraryPathError, listDirectory, resolveInRoot, scanVideos, type LibraryEntry } from '../core/library.js';
import { MediaToolError } from '../core/media/probe.js';
import type { IndexResult, LibraryIndex } from './libraryIndex.js';
import type { Logger } from './matchService.js';
import { planFiles, REVIEW_THRESHOLD, type PlanItem } from './planService.js';
import type { ProbeCache } from './probeCache.js';

const FIRST_RUN_DELAY_MS = 10_000;
const PROBE_BATCH = 200;

export interface IndexerLog extends Logger {
  error(obj: object, msg?: string): void;
}

/** Entrée d'index d'un chemin ciblé s'il désigne un fichier vidéo ; `undefined` pour un dossier (parcouru ensuite par `scanVideos`). */
async function videoFile(root: string, rel: string): Promise<LibraryEntry | undefined> {
  const { abs, rel: real } = await resolveInRoot(root, rel);
  const st = await stat(abs);
  if (st.isDirectory()) return undefined;
  if (!st.isFile() || !isVideo(abs)) throw new LibraryPathError('Le chemin doit désigner un dossier ou un fichier vidéo.', 400);
  return { name: real.split('/').pop()!, path: real, type: 'file', size: st.size, mtimeMs: st.mtimeMs };
}

/** Verdict d'index pour un élément de plan. Un fichier n'est « ok » (liste blanche) que si le nom est déjà le bon ET la correspondance sûre. */
export function toResult(item: PlanItem): IndexResult {
  const base = { destination: item.destination, match: item.match, message: item.message, originalLanguage: item.originalLanguage };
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
 * Parcourt la bibliothèque, tient l'index à jour et vérifie les fichiers nouveaux ou modifiés par lots de `scanBatch`
 * (un lot = un commit en base, donc un avancement visible et reprenable) : tous les lots du run avec `scanDrain`, un seul sinon.
 * Un seul run à la fois. Ne renomme jamais rien.
 */
export class Indexer {
  lastRunAt: number | null = null;
  lastError: string | null = null; // ponytail: en mémoire, perdu au redémarrage ; à persister si l'UI en a besoin.
  /** Fichiers `pending` laissés de côté au dernier run car modifiés depuis moins de `scanMinAgeMinutes` (même limite de persistance que `lastError`). */
  tooRecent = 0;
  /** Progression du run en cours (ou du dernier) : phase, fichiers trouvés / à vérifier / déjà vérifiés, horodatages ms epoch. */
  progress: {
    phase: 'scanning' | 'verifying' | 'probing' | null;
    found: number;
    toVerify: number;
    done: number;
    /** Phase `probing` : fichiers à sonder (ffprobe) et déjà sondés pendant ce run. */
    toProbe: number;
    probed: number;
    startedAt: number | null;
    updatedAt: number | null;
  } = {
    phase: null,
    found: 0,
    toVerify: 0,
    done: 0,
    toProbe: 0,
    probed: 0,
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
    /** Sans lui, pas de sonde des pistes : l'index ne sait pas quels fichiers nettoyer. */
    private readonly probes?: ProbeCache,
  ) {}

  get running(): boolean {
    return this.current !== undefined;
  }

  /**
   * Lance un run en arrière-plan ; `false` si un run est déjà en cours (ou si l'indexeur est arrêté).
   * `paths` (scan ciblé, issus de `resolveTargets`) : seulement ces dossiers ou fichiers, sans toucher au choix de dossiers enregistré.
   */
  start(paths?: string[]): boolean {
    if (this.current || this.stopped) return false;
    this.current = this.run(paths).finally(() => {
      this.current = undefined;
    });
    return true;
  }

  /** Dossiers scannés : le choix fait dans l'interface, sinon SCAN_FOLDERS ; vide = tout. */
  scanFolders(): string[] {
    return this.index.getScanFolders() ?? this.config.scanFolders ?? [];
  }

  /** Dossiers de premier niveau de MEDIA_ROOT, proposés au choix. */
  async availableFolders(): Promise<string[]> {
    return (await listDirectory(this.config.mediaRoot)).entries.filter((e) => e.type === 'dir').map((e) => e.name);
  }

  /** Valide les chemins d'un scan ciblé (dossier ou fichier vidéo sous MEDIA_ROOT, jamais la racine) et les renvoie sous leur forme réelle, sans doublon. Lève `LibraryPathError`. */
  async resolveTargets(paths: string[]): Promise<string[]> {
    const out = new Set<string>();
    for (const p of paths) {
      const { abs, rel } = await resolveInRoot(this.config.mediaRoot, p);
      const st = await stat(abs).catch(() => undefined);
      if (!rel || !st) throw new LibraryPathError('Chemin invalide.', 400);
      if (!st.isDirectory() && !(st.isFile() && isVideo(abs))) throw new LibraryPathError('Le chemin doit désigner un dossier ou un fichier vidéo.', 400);
      out.add(rel);
    }
    return [...out];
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
    return createHash('sha256').update(JSON.stringify([this.config.movieFormat, this.config.episodeFormat, 'keep'])).digest('hex').slice(0, 16);
  }

  /** Vérifie les fichiers `pending` auprès des fournisseurs, par lots. */
  private async verify(maxMtime: number, fmt: string, within?: string[]): Promise<void> {
    const { config } = this;
    this.tooRecent = this.index.countTooRecent(maxMtime, within);
    const eligible = this.index.countPending(within) - this.tooRecent;
    this.progress.phase = 'verifying';
    this.progress.toVerify = config.scanDrain ? eligible : Math.min(eligible, config.scanBatch);
    this.progress.updatedAt = Date.now();
    while (!this.stopped) {
      const todo = this.index.pending(config.scanBatch, maxMtime, within);
      if (todo.length === 0) return;
      // Les fichiers à association manuelle (mémorisée par chemin) sont planifiés avec leur choix, par choix identique, et priment sur le verrou de dossier ;
      // les autres restent en mode auto.
      const choices = this.index.choices(todo);
      const batches = new Map<string, { choice: MediaMatch | undefined; files: string[] }>();
      for (const f of todo) {
        const choice = choices.get(f);
        const key = choice ? JSON.stringify(choice) : '';
        const batch = batches.get(key) ?? { choice, files: [] };
        batch.files.push(f);
        batches.set(key, batch);
      }
      const results = new Map<string, IndexResult>();
      const transient = new Set<PlanItem>();
      for (const { choice, files } of batches.values()) {
        const planned = await planFiles(this.registry, config, files, 'auto', this.log, choice, choice ? undefined : (f) => this.index.folderMatch(f));
        for (const item of planned.items) {
          if (planned.transient.has(item)) transient.add(item);
          else results.set(item.source, toResult(item));
        }
      }
      this.index.resolve(results, fmt);
      this.progress.done += results.size;
      this.progress.toVerify = Math.max(this.progress.toVerify, this.progress.done); // un doublon libéré peut s'ajouter en cours de route
      this.progress.updatedAt = Date.now();
      // Échec passager d'un fournisseur : ces fichiers restent pending (réessayés au prochain run), jamais no_match, et le run s'arrête.
      if (transient.size > 0) {
        this.lastError = `Fournisseur indisponible : ${transient.size} fichier(s) laissé(s) en attente.`;
        return;
      }
      // Garde-fou : le premier chemin du lot (le plus petit) est toujours pending = le lot n'a rien réduit, on s'arrête plutôt que de boucler.
      // Même seuil que le lot : les fichiers trop récents ne comptent pas, et un lot qui n'en contient que s'arrête dès `todo` vide.
      if (!config.scanDrain || this.index.pending(1, maxMtime, within)[0] === todo[0]) return;
    }
  }

  /**
   * Sonde (ffprobe, un fichier à la fois) les fichiers vérifiés qui n'ont pas de sonde à jour et note dans l'index combien de pistes retirer :
   * la section Nettoyer lit l'index sans re-scan. Un fichier inchangé a déjà sa sonde (voir `LibraryIndex.touch`) et n'est pas revu.
   * shortcut: une sonde en échec (fichier illisible) est notée sans résultat et n'est retentée qu'après modification du fichier ; ajouter un délai de reprise si besoin.
   */
  private async probe(within?: string[]): Promise<void> {
    const { probes, config } = this;
    if (!probes) return;
    this.progress.phase = 'probing';
    this.progress.toProbe = this.index.cleanCounts(true, within).unprobed;
    for (let rows = this.index.unprobed(PROBE_BATCH, within); rows.length > 0 && !this.stopped; rows = this.index.unprobed(PROBE_BATCH, within)) {
      for (const { path: rel, originalLanguage } of rows) {
        if (this.stopped) return;
        try {
          const { abs } = await resolveInRoot(config.mediaRoot, rel);
          const st = await stat(abs);
          this.index.setProbe(rel, await probes.vfqTracks(rel, abs, st.size, st.mtimeMs, originalLanguage));
        } catch (err) {
          if (err instanceof MediaToolError && err.status === 503) {
            this.lastError ??= err.message; // ffprobe absent : inutile d'insister fichier par fichier
            return;
          }
          this.log.warn({ err, file: rel }, 'Sonde des pistes en échec');
          this.index.setProbe(rel, null);
        }
        this.progress.probed++;
        this.progress.updatedAt = Date.now();
      }
    }
  }

  private async run(targets?: string[]): Promise<void> {
    this.lastError = null;
    this.tooRecent = 0;
    const now = Date.now();
    this.progress = { phase: 'scanning', found: 0, toVerify: 0, done: 0, toProbe: 0, probed: 0, startedAt: now, updatedAt: now };
    const { config } = this;
    const fmt = this.fmtHash();
    try {
      // ponytail: les chemins vus sont gardés en mémoire (~100 octets/fichier) ; passer à une table temporaire au-delà du million de fichiers.
      const seen = new Set<string>();
      let skipped = 0;
      const onError = (rel: string, err: unknown): void => {
        skipped++;
        this.log.warn({ err, dir: rel }, 'Dossier illisible, ignoré');
      };
      // Scan ciblé : les chemins demandés ; sinon les dossiers choisis (SCAN_FOLDERS) ou toute la racine. Un dossier en échec est loggé et le scan passe au suivant.
      for (const folder of targets ?? (this.scanFolders().length ? this.scanFolders() : [''])) {
        let cursor: string | undefined;
        try {
          const file = targets ? await videoFile(config.mediaRoot, folder) : undefined;
          if (file) {
            this.index.touch([file], fmt);
            seen.add(file.path);
            this.progress.found = seen.size;
            continue;
          }
          do {
            if (this.stopped) return;
            const page = await scanVideos(config.mediaRoot, folder, { cursor, maxDepth: config.maxScanDepth, onError });
            this.index.touch(page.files, fmt);
            for (const f of page.files) seen.add(f.path);
            this.progress.found = seen.size;
            this.progress.updatedAt = Date.now();
            cursor = page.next ?? undefined;
          } while (cursor);
        } catch (err) {
          onError(folder, err);
        }
      }
      if (skipped > 0) this.lastError = `${skipped} dossier(s) ignoré(s) car illisible(s) : voir les logs.`;
      // Parcours complet et sans erreur. Racine vide = dossier probablement démonté ; dossier ignoré = ses fichiers ne sont pas « disparus » : on ne vide pas l'index.
      // Scan ciblé : seuls les fichiers du périmètre peuvent disparaître, les autres n'ont pas été parcourus.
      if (seen.size > 0 && skipped === 0) this.index.purge(seen, targets);

      // Seuil fixé pour tout le run : un fichier qui mûrit en cours de route attend le run suivant (la garde anti-boucle reste cohérente).
      const maxMtime = config.scanMinAgeMinutes > 0 ? now - config.scanMinAgeMinutes * 60_000 : Number.MAX_SAFE_INTEGER;
      await this.verify(maxMtime, fmt, targets);
      // Même après un fournisseur en panne : la sonde est locale et ne dépend que des fichiers déjà vérifiés.
      await this.probe(targets);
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
