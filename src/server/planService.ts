import path from 'node:path';
import type { MediaMatch, ProviderId } from '../api/provider.js';
import type { ProviderRegistry } from '../api/registry.js';
import type { Config } from '../config/env.js';
import { cardFolder, LibraryPathError } from '../core/library.js';
import type { ScoredMatch } from '../core/matcher.js';
import { buildDestination } from '../core/namer.js';
import { parseFilename } from '../core/parser/parseFilename.js';
import { pathExists, resolveNewPath } from '../core/rename.js';
import { matchFilename, originalLanguageOf, type Logger, type SearchCache } from './matchService.js';

/** En dessous, la proposition n'est pas cochée par défaut (et jamais validée automatiquement par l'index). */
export const REVIEW_THRESHOLD = 0.6;
const CONCURRENCY = 4;

export type PlanStatus = 'ready' | 'review' | 'unchanged' | 'conflict' | 'duplicate' | 'no-match' | 'error' | 'ignored';

export interface PlanItem {
  source: string;
  status: PlanStatus;
  destination?: string;
  message?: string;
  /** Index uniquement (`duplicate`) : les autres fichiers du groupe qui visent la même destination. */
  duplicateOf?: string[];
  /** `type` : absent des lignes d'index écrites avant son ajout. */
  match?: { provider: ProviderId; id: string; title: string; year?: number; score: number; type?: 'movie' | 'series' };
  /** VO (ISO 639-1) du meilleur résultat si `STRIP_OTHER_LANGUAGES` et connue : l'index s'en sert pour sonder les pistes. */
  originalLanguage?: string;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

/** Correspondance + destination d'un fichier, sans détection de conflit (voir `detectConflicts`). */
async function planOne(
  registry: ProviderRegistry,
  config: Config,
  source: string,
  requested: string,
  log: Logger,
  cache: SearchCache,
  forced?: MediaMatch,
): Promise<{ item: PlanItem; transient: boolean }> {
  // Le nom du dossier de la carte (`Series/Les Tortues Ninja 2003`) porte souvent l'année que le nom du fichier n'a pas ; un fichier sans dossier n'a pas d'indice.
  const { folder } = cardFolder(source);
  const yearHint = folder === source ? undefined : parseFilename(path.posix.basename(folder)).year;
  const outcome = await matchFilename(registry, path.posix.basename(source), requested, log, cache, forced, yearHint);
  const transient = outcome.transient === true || outcome.error?.status === 502;
  if (outcome.error) return { item: { source, status: 'error', message: outcome.error.message }, transient };
  const best = outcome.matches[0];
  if (!best) return { item: { source, status: 'no-match', message: 'Aucune correspondance trouvée.' }, transient };

  const { parsed } = outcome;
  const match = {
    provider: best.provider,
    id: best.id,
    title: best.title,
    ...(best.year !== undefined ? { year: best.year } : {}),
    // Une renumérotation reste « à vérifier » : l'index dérive ce statut du score.
    score: outcome.renumbered ? Math.min(best.score, REVIEW_THRESHOLD - 0.01) : best.score,
    type: best.type,
  };
  const vo = config.stripOtherLanguages ? originalLanguageOf(outcome.matches) : null;
  const voField = vo ? { originalLanguage: vo } : {};
  const isEpisode = best.type === 'series';
  if (isEpisode && parsed.episodes.length === 0) {
    return { item: { source, status: 'no-match', match, ...voField, message: "Série trouvée mais aucun numéro d'épisode dans le nom." }, transient };
  }
  // Un nom d'épisode apparié à un film se rangerait sous le nom du film : tous les épisodes viseraient la même destination.
  if (!isEpisode && parsed.episodes.length > 0) {
    return { item: { source, status: 'error', match, ...voField, message: `Le nom ressemble à un épisode mais « ${best.title} » est un film : proposition refusée.` }, transient };
  }
  try {
    let destination = buildDestination(isEpisode ? config.episodeFormat : config.movieFormat, {
      kind: isEpisode ? 'episode' : 'movie',
      title: best.title,
      year: best.year ?? parsed.year,
      season: outcome.renumbered ? outcome.episodes[0]?.season : parsed.season,
      part: parsed.part,
      episodes: outcome.renumbered ? outcome.episodes.map((e) => e.episode) : parsed.episodes,
      episodeTitle: outcome.episodes.map((e) => e.title).filter(Boolean).join(' & ') || undefined,
      extension: path.posix.extname(source),
    });
    // Le fichier reste dans son dossier : seul son nom change (pas de déplacement, donc pas de EXDEV entre volumes).
    destination = path.posix.join(path.posix.dirname(source), path.posix.basename(destination));
    return { item: { source, status: match.score >= REVIEW_THRESHOLD ? 'ready' : 'review', destination, match, ...voField }, transient };
  } catch (err) {
    return { item: { source, status: 'error', match, ...voField, message: (err as Error).message }, transient };
  }
}

/** Détection des conflits, dans l'ordre : fichier déjà présent ou destination déjà prise dans ce lot. */
async function detectConflicts(config: Config, items: PlanItem[]): Promise<void> {
  const taken = new Set<string>();
  for (const item of items) {
    if (!item.destination) continue;
    if (item.destination === item.source) {
      item.status = 'unchanged';
      taken.add(item.destination.toLowerCase());
      continue;
    }
    const key = item.destination.toLowerCase();
    let exists = false;
    try {
      exists = await pathExists(await resolveNewPath(config.mediaRoot, item.destination));
    } catch (err) {
      if (err instanceof LibraryPathError) {
        item.status = 'error';
        item.message = err.message;
        continue;
      }
      throw err;
    }
    if (exists || taken.has(key)) {
      item.status = 'conflict';
      item.message = exists ? 'Un fichier existe déjà à cette destination.' : 'Même destination qu’un autre fichier du lot.';
    } else {
      taken.add(key);
    }
  }
}

/**
 * Plan de renommage d'un lot de fichiers (chemins relatifs à MEDIA_ROOT), dans l'ordre d'entrée.
 * `transient` : éléments dont l'échec vient d'un fournisseur (réessayer plus tard, ne pas conclure « sans correspondance »).
 */
export async function planFiles(
  registry: ProviderRegistry,
  config: Config,
  files: string[],
  requested: string,
  log: Logger,
  forced?: MediaMatch,
  /** Association de série déjà connue d'une carte (index) : verrou de départ, évite de re-chercher la série pour chaque épisode. */
  lockOf?: (folder: string) => ScoredMatch | undefined,
): Promise<{ items: PlanItem[]; transient: Set<PlanItem> }> {
  const cache: SearchCache = new Map();
  const planned = new Array<{ item: PlanItem; transient: boolean }>(files.length);
  const plan = async (i: number, force?: MediaMatch): Promise<void> => {
    planned[i] = await planOne(registry, config, files[i] as string, requested, log, cache, force);
  };
  if (forced || requested !== 'auto') {
    await mapLimit(files.map((_, i) => i), CONCURRENCY, (i) => plan(i, forced));
  } else {
    // Les épisodes d'une même carte partagent la série du premier plan fiable : sinon deux épisodes d'un dossier pourraient finir sous deux séries.
    const cards = new Map<string, number[]>();
    const loose: number[][] = []; // fichiers directement dans une bibliothèque : pas de carte, pas de verrou
    files.forEach((f, i) => {
      const { folder } = cardFolder(f);
      if (folder === f) loose.push([i]);
      else cards.set(folder, [...(cards.get(folder) ?? []), i]);
    });
    await mapLimit([...loose.map((idx) => ({ folder: undefined, idx })), ...[...cards].map(([folder, idx]) => ({ folder, idx }))], CONCURRENCY, async ({ folder, idx }) => {
      let lock = folder === undefined ? undefined : lockOf?.(folder);
      const rest = [...idx];
      while (!lock && rest.length > 0) {
        const i = rest.shift() as number;
        await plan(i);
        const { item, transient } = planned[i] as (typeof planned)[number];
        // Une renumérotation est plafonnée sous le seuil : elle ne verrouille jamais.
        if (folder !== undefined && !transient && item.match?.type === 'series' && item.match.score >= REVIEW_THRESHOLD) lock = { ...item.match, type: 'series' };
      }
      await mapLimit(rest, CONCURRENCY, (i) => plan(i, lock && parseFilename(path.posix.basename(files[i] as string)).episodes.length > 0 ? lock : undefined));
    });
  }
  const items = planned.map((p) => p.item);
  await detectConflicts(config, items);
  return { items, transient: new Set(planned.filter((p) => p.transient).map((p) => p.item)) };
}
