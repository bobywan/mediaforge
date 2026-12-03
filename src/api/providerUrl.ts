import type { ProviderId } from './provider.js';

export interface ProviderRef {
  provider: ProviderId;
  id: string;
  type: 'movie' | 'series';
}

const TMDB_HOSTS = new Set(['themoviedb.org', 'www.themoviedb.org']);
const TVMAZE_HOSTS = new Set(['tvmaze.com', 'www.tvmaze.com']);
const LANG_PREFIX = /^[a-z]{2}(-[a-z]{2})?$/i; // `/fr/movie/…`

/**
 * Reconnaît l'adresse d'une fiche TMDb (film ou série) ou TVmaze (série) et n'en extrait que l'identifiant :
 * l'URL n'est jamais appelée (hôte exact, id numérique), seul le fournisseur est interrogé ensuite par son API. `null` si non reconnue.
 */
export function parseProviderUrl(input: string): ProviderRef | null {
  let text = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`; // adresse collée sans protocole
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.port) return null;

  const [a, b, c] = url.pathname.split('/').filter(Boolean);
  if (TMDB_HOSTS.has(url.hostname)) {
    const [kind, slug] = a === 'movie' || a === 'tv' ? [a, b] : a && LANG_PREFIX.test(a) ? [b, c] : [];
    const id = (kind === 'movie' || kind === 'tv') && slug ? /^(\d{1,12})(?:-|$)/.exec(slug)?.[1] : undefined;
    return id ? { provider: 'tmdb', id: String(Number(id)), type: kind === 'movie' ? 'movie' : 'series' } : null;
  }
  if (TVMAZE_HOSTS.has(url.hostname) && a === 'shows' && b && /^\d{1,12}$/.test(b)) {
    return { provider: 'tvmaze', id: String(Number(b)), type: 'series' };
  }
  return null;
}
