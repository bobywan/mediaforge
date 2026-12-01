import type { EpisodeDetails, MediaMatch, ProviderId, SearchQuery } from '../api/provider.js';
import type { ProviderRegistry } from '../api/registry.js';
import { rankMatches, type ScoredMatch } from '../core/matcher.js';
import { parseFilename } from '../core/parser/parseFilename.js';
import type { ParsedMedia } from '../core/types.js';

export interface MatchError {
  status: 400 | 502;
  message: string;
}

export interface MatchOutcome {
  parsed: ParsedMedia;
  provider: ProviderId | null;
  matches: ScoredMatch[];
  episodes: EpisodeDetails[];
  error?: MatchError;
  /** Présent si un fournisseur a échoué de façon probablement passagère (résultat peut-être incomplet). */
  transient?: true;
}

type SearchResult = { provider: ProviderId | null; raw: MediaMatch[]; failed?: boolean } | { error: MatchError };

/** Évite de relancer la même recherche pour chaque épisode d'une série. */
export type SearchCache = Map<string, Promise<SearchResult>>;

export interface Logger {
  warn(obj: object, msg?: string): void;
}

async function search(
  registry: ProviderRegistry,
  requested: string,
  query: SearchQuery,
  log: Logger,
): Promise<SearchResult> {
  if (requested === 'auto') {
    const { provider, matches, failed } = await registry.searchAutoDetailed(query);
    return { provider, raw: matches, failed };
  }
  const provider = registry.get(requested as ProviderId);
  if (!provider || !provider.isConfigured()) {
    return { error: { status: 400, message: `Fournisseur « ${requested} » indisponible ou non configuré.` } };
  }
  try {
    const raw = await provider.search(query);
    registry.record(provider.id);
    return { provider: provider.id, raw };
  } catch (err) {
    registry.record(provider.id, err);
    log.warn({ err, provider: requested }, 'Recherche en erreur');
    return { error: { status: 502, message: `Le fournisseur « ${requested} » a échoué.` } };
  }
}

export async function matchFilename(
  registry: ProviderRegistry,
  filename: string,
  requested = 'auto',
  log: Logger = { warn: () => {} },
  cache?: SearchCache,
  forced?: MediaMatch,
  /** Année lue dans le nom du dossier de la carte : départage des titres homonymes quand le nom du fichier n'en a pas. */
  yearHint?: number,
): Promise<MatchOutcome> {
  const parsed = parseFilename(filename);
  if (!parsed.title) return { parsed, provider: null, matches: [], episodes: [] };
  // Association choisie à la main : pas de recherche, confiance maximale.
  if (forced) return withEpisodes(registry, parsed, forced.provider, [{ ...forced, score: 1 }], log, false);

  const cached = (query: SearchQuery): Promise<SearchResult> => {
    const key = JSON.stringify([requested, query]);
    let pending = cache?.get(key);
    if (!pending) {
      pending = search(registry, requested, query, log);
      cache?.set(key, pending);
    }
    return pending;
  };
  const year = parsed.year ?? yearHint;
  let query: SearchQuery = { title: parsed.title, kind: parsed.kind, ...(year ? { year } : {}) };
  let result = await cached(query);
  // Année venue du dossier seulement (pas du fichier) et aucun résultat : elle est peut-être fausse, une seule recherche de repli sans année.
  if (!parsed.year && year && !('error' in result) && result.raw.length === 0 && !result.failed) {
    query = { title: parsed.title, kind: parsed.kind };
    result = await cached(query);
  }
  if ('error' in result) return { parsed, provider: null, matches: [], episodes: [], error: result.error };

  return withEpisodes(registry, parsed, result.provider, rankMatches(query, result.raw), log, result.failed === true);
}

/** Détails des épisodes du meilleur résultat (si c'est une série). */
async function withEpisodes(
  registry: ProviderRegistry,
  parsed: ParsedMedia,
  providerId: ProviderId | null,
  matches: ScoredMatch[],
  log: Logger,
  failed: boolean,
): Promise<MatchOutcome> {
  const best = matches[0];
  const episodes: EpisodeDetails[] = [];
  let transient = failed;
  const provider = providerId ? registry.get(providerId) : undefined;
  if (best && best.type === 'series' && parsed.season !== undefined && provider?.getEpisode) {
    for (const ep of parsed.episodes) {
      try {
        const details = await provider.getEpisode(best.id, parsed.season, ep);
        if (details) episodes.push(details);
      } catch (err) {
        transient = true;
        log.warn({ err, episode: ep }, 'Détail d’épisode indisponible');
      }
    }
  }
  return { parsed, provider: providerId, matches, episodes, ...(transient ? { transient: true as const } : {}) };
}

/** VO (ISO 639-1) du meilleur match qui en porte une ; `null` si inconnue (la détection par langue est alors coupée : jamais de retrait sur une VO incertaine). */
export function originalLanguageOf(matches: MediaMatch[]): string | null {
  return matches.find((m) => m.originalLanguage)?.originalLanguage ?? null;
}

/** VO d'un fichier relatif (recherche sur son nom, `auto`) ; `null` si inconnue ou si la recherche échoue. */
export async function resolveOriginalLanguage(registry: ProviderRegistry, rel: string, log?: Logger): Promise<string | null> {
  try {
    return originalLanguageOf((await matchFilename(registry, rel.split('/').pop()!, 'auto', log)).matches);
  } catch (err) {
    log?.warn({ err }, 'VO introuvable');
    return null;
  }
}
