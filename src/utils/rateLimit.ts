import type { ProviderId } from '../api/provider.js';

/** Attend son tour ; résout quand l'appel peut partir. */
export type Limiter = () => Promise<void>;

/** Intervalle minimum entre deux appels, par fournisseur (au-delà, les API risquent de répondre 429). */
export const MIN_INTERVAL_MS: Record<ProviderId, number> = {
  tmdb: 100,
  tvmaze: 100,
};

/** Réserve des créneaux espacés de `intervalMs` : les timers croissants servent les appels dans l'ordre d'arrivée (FIFO). */
export function createLimiter(intervalMs: number): Limiter {
  let nextSlot = 0;
  return () => {
    const now = Date.now();
    const start = Math.max(now, nextSlot);
    nextSlot = start + intervalMs;
    return start > now ? new Promise((resolve) => setTimeout(resolve, start - now)) : Promise.resolve();
  };
}
