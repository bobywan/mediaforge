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
  /** Présent si `episodes` porte une autre numérotation que le nom du fichier (celle du fournisseur retenu). */
  renumbered?: true;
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
  const cached = (query: SearchQuery, from = requested): Promise<SearchResult> => {
    const key = JSON.stringify([from, query]);
    let pending = cache?.get(key);
    if (!pending) {
      pending = search(registry, from, query, log);
      cache?.set(key, pending);
    }
    return pending;
  };
  // Association imposée : pas de recherche. Choix manuel = confiance maximale ; verrou de dossier = score de l'association d'origine.
  if (forced) {
    const query: SearchQuery = { title: forced.title, kind: parsed.kind, ...(forced.year ? { year: forced.year } : {}) };
    const score = 'score' in forced && typeof forced.score === 'number' ? forced.score : 1;
    return withEpisodes(registry, parsed, forced.provider, [{ ...forced, score }], log, false, requested === 'auto' ? query : undefined, cached);
  }
  const year = parsed.year ?? yearHint;
  let query: SearchQuery = { title: parsed.title, kind: parsed.kind, ...(year ? { year } : {}) };
  let result = await cached(query);
  // Année venue du dossier seulement (pas du fichier) et aucun résultat : elle est peut-être fausse, une seule recherche de repli sans année.
  if (!parsed.year && year && !('error' in result) && result.raw.length === 0 && !result.failed) {
    query = { title: parsed.title, kind: parsed.kind };
    result = await cached(query);
  }
  if ('error' in result) return { parsed, provider: null, matches: [], episodes: [], error: result.error };

  return withEpisodes(registry, parsed, result.provider, rankMatches(query, result.raw), log, result.failed === true, requested === 'auto' ? query : undefined, cached);
}

/** « Épisode 5 » : nom de remplissage d'un fournisseur qui n'a pas le titre. */
const PLACEHOLDER_TITLE = /^[eé]pisode\s*\d+$/i;
/** En dessous, la série trouvée chez un autre fournisseur n'est pas sûre : mieux vaut pas de titre qu'un titre faux. */
const FALLBACK_MIN_SCORE = 0.8;

/** Détails des épisodes du meilleur résultat (si c'est une série). */
async function withEpisodes(
  registry: ProviderRegistry,
  parsed: ParsedMedia,
  providerId: ProviderId | null,
  matches: ScoredMatch[],
  log: Logger,
  failed: boolean,
  /** Mode auto seulement : recherche à rejouer chez les autres fournisseurs pour un titre d'épisode manquant. */
  fallback?: SearchQuery,
  searchFrom?: (query: SearchQuery, provider: ProviderId) => Promise<SearchResult>,
): Promise<MatchOutcome> {
  const best = matches[0];
  const episodes: EpisodeDetails[] = [];
  let transient = failed;
  let renumbered = false;
  // Un anime sans saison dans son nom est rangé en saison 1 (voir namer) : on cherche le titre au même endroit.
  const season = parsed.season ?? (parsed.kind === 'anime' ? 1 : undefined);
  if (best && best.type === 'series' && season !== undefined) {
    const provider = providerId ? registry.get(providerId) : undefined;
    const others = fallback ? registry.forKind(fallback.kind).filter((p) => p.id !== providerId && p.getEpisode) : [];
    const seriesIds = new Map<ProviderId, string | undefined>();
    if (providerId) seriesIds.set(providerId, best.id);

    let unknownToProvider = 0;
    for (const ep of parsed.episodes) {
      let found: EpisodeDetails | undefined;
      for (const p of provider ? [provider, ...others] : others) {
        if (!p.getEpisode) continue;
        try {
          if (!seriesIds.has(p.id)) {
            const result = await searchFrom!(fallback!, p.id);
            if ('error' in result) throw new Error(result.error.message);
            const hit = rankMatches(fallback!, result.raw).find((m) => m.type === 'series' && m.score >= FALLBACK_MIN_SCORE);
            seriesIds.set(p.id, hit?.id);
          }
          const id = seriesIds.get(p.id);
          const details = id === undefined ? null : await p.getEpisode(id, season, ep);
          if (!details) {
            if (p === provider) unknownToProvider++;
            continue;
          }
          if (details.title && !PLACEHOLDER_TITLE.test(details.title)) {
            found = details;
            break;
          }
          const { title: _, ...untitled } = details;
          found ??= untitled;
        } catch (err) {
          transient = true;
          log.warn({ err, episode: ep, provider: p.id }, 'Détail d’épisode indisponible');
        }
      }
      if (found) episodes.push(found);
    }
    // Saison que le fournisseur retenu ne connaît pas (TMDb : « Jujutsu Kaisen » tient en une saison) : on retrouve les épisodes par date.
    if (season > 1 && provider?.getSeason && unknownToProvider > 0 && unknownToProvider === parsed.episodes.length && episodes.length === unknownToProvider) {
      try {
        const all = await provider.getSeason(best.id, 1);
        const mapped = episodes.map((e) => sameAirDate(all, e)).filter((e) => e !== undefined);
        if (mapped.length === episodes.length) {
          episodes.splice(0, episodes.length, ...mapped);
          renumbered = true;
        }
      } catch (err) {
        transient = true;
        log.warn({ err, provider: providerId }, 'Saison indisponible');
      }
    }
  }
  return {
    parsed,
    provider: providerId,
    matches,
    episodes,
    ...(renumbered ? { renumbered: true as const } : {}),
    ...(transient ? { transient: true as const } : {}),
  };
}

/** L'unique épisode de `all` diffusé à la date de `wanted` (à un jour près : fuseaux horaires), avec son titre s'il en a un vrai. */
function sameAirDate(all: EpisodeDetails[], wanted: EpisodeDetails): EpisodeDetails | undefined {
  if (!wanted.airDate) return undefined;
  const date = Date.parse(wanted.airDate);
  const days = (e: EpisodeDetails) => Math.abs(Date.parse(e.airDate ?? '') - date) / 86_400_000;
  let hits = all.filter((e) => days(e) === 0);
  if (hits.length === 0) hits = all.filter((e) => days(e) <= 1);
  const [hit] = hits;
  if (!hit || hits.length > 1) return undefined;
  const title = hit.title && !PLACEHOLDER_TITLE.test(hit.title) ? hit.title : wanted.title;
  return { ...hit, ...(title ? { title } : {}) };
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
