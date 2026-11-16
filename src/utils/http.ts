export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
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
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** GET JSON avec timeout et nouvelles tentatives. Lève HttpError pour un statut non 2xx. */
export async function fetchJson<T>(url: string, options: FetchJsonOptions = {}): Promise<T> {
  const { headers, timeoutMs = 10_000, retries = 2, retryDelayMs = 300 } = options;
  const doFetch = options.fetch ?? fetch;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await doFetch(url, {
        headers: { accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return (await res.json()) as T;
      const error = new HttpError(`HTTP ${res.status} sur ${new URL(url).host}`, res.status, url);
      if (res.status !== 429 && res.status < 500) throw error;
      lastError = error;
    } catch (err) {
      if (err instanceof HttpError && err.status !== 429 && err.status < 500) throw err;
      lastError = err;
    }
    if (attempt < retries) await sleep(retryDelayMs * 2 ** attempt);
  }
  throw lastError;
}
