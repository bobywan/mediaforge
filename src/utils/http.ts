import type { Limiter } from './rateLimit.js';

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
    /** Début du corps de la réponse d'erreur (certaines API y détaillent la cause, ex. quota dépassé). */
    readonly body = '',
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface FetchJsonOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Nombre de nouvelles tentatives (429, 5xx, erreurs réseau). */
  retries?: number;
  retryDelayMs?: number;
  fetch?: typeof fetch;
  /** Limiteur de débit du fournisseur, attendu avant chaque requête (nouvelles tentatives comprises). */
  limiter?: Limiter;
}

const MAX_RETRY_AFTER_MS = 30_000;

/** Retry-After en secondes (la forme date HTTP n'est pas gérée : repli sur le délai par défaut). */
function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get('retry-after')?.trim();
  const seconds = Number(raw);
  return raw && Number.isFinite(seconds) && seconds >= 0
    ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
    : undefined;
}

/** Retire la clé API de l'URL conservée dans l'erreur : elle finirait dans les logs. */
function redact(url: string): string {
  const u = new URL(url);
  for (const key of ['apikey', 'api_key']) u.searchParams.delete(key);
  return u.toString();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** GET JSON avec timeout et nouvelles tentatives. Lève HttpError pour un statut non 2xx. */
export async function fetchJson<T>(url: string, options: FetchJsonOptions = {}): Promise<T> {
  const { headers, timeoutMs = 10_000, retries = 2, retryDelayMs = 300, limiter } = options;
  const doFetch = options.fetch ?? fetch;
  let lastError: unknown;
  let delay: number | undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    delay = undefined;
    try {
      await limiter?.();
      const res = await doFetch(url, {
        headers: { accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return (await res.json()) as T;
      const body = (await res.text().catch(() => '')).slice(0, 200);
      const error = new HttpError(`HTTP ${res.status} sur ${new URL(url).host}`, res.status, redact(url), body);
      if (res.status !== 429 && res.status < 500) throw error;
      lastError = error;
      if (res.status === 429) delay = retryAfterMs(res);
    } catch (err) {
      if (err instanceof HttpError && err.status !== 429 && err.status < 500) throw err;
      lastError = err;
    }
    if (attempt < retries) await sleep(delay ?? retryDelayMs * 2 ** attempt);
  }
  throw lastError;
}
