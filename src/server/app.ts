import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ApiCache } from '../api/cache.js';
import { createRegistry, type ProviderRegistry } from '../api/registry.js';
import type { Config } from '../config/env.js';
import { AnalysisJob } from './analysisJob.js';
import { Indexer } from './indexer.js';
import { registerAnalysisRoutes } from './routes/analysis.js';
import { LibraryIndex } from './libraryIndex.js';
import { registerCacheRoutes } from './routes/cache.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerLibraryRoutes } from './routes/library.js';
import { registerLibraryIndexRoutes } from './routes/libraryIndex.js';
import { registerMatchRoutes } from './routes/match.js';
import { registerMediaRoutes, stripVideo } from './routes/media.js';
import { registerParseRoutes } from './routes/parse.js';
import { registerRenameRoutes } from './routes/rename.js';
import { registerProviderRoutes } from './routes/providers.js';
import { resolveOriginalLanguage } from './matchService.js';
import { ProbeCache } from './probeCache.js';
import { StripBatchJob } from './stripBatch.js';
import { refreshProbe } from './cleanIndex.js';


export interface AppOptions {
  config: Config;
  registry?: ProviderRegistry;
  /** Cache persistant des fournisseurs ; sans lui, rien n'est écrit sur disque. */
  cache?: ApiCache;
}

/** `public/` à côté de `src/` ou `dist/`. Dans un exécutable SEA (CJS), import.meta.url est absent : repli sur le dossier courant. */
function defaultPublicDir(): string {
  try {
    return fileURLToPath(new URL('../../public/', import.meta.url));
  } catch {
    return path.join(process.cwd(), 'public');
  }
}

export async function buildApp({ config, registry, cache }: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: config.logLevel } });
  const providers =
    registry ??
    createRegistry({
      tmdbApiKey: config.tmdbApiKey,
      tmdbReadToken: config.tmdbReadToken,
      tmdbLanguage: config.tmdbLanguage,
      omdbApiKey: config.omdbApiKey,
      omdbDailyLimit: config.omdbDailyLimit,
      anidbClient: config.anidbClient,
      anidbClientVersion: config.anidbClientVersion,
      dataDir: config.dataDir,
    }, cache, app.log);

  registerHealthRoutes(app);
  registerParseRoutes(app);
  registerMatchRoutes(app, providers);
  registerLibraryRoutes(app, config.mediaRoot, config.maxScanDepth);
  // L'index partage le fichier SQLite du cache : sans cache, pas d'index (routes /api/index en 503).
  const index = cache ? new LibraryIndex(cache.db) : undefined;
  const probes = new ProbeCache(cache?.db);
  const indexer = index ? new Indexer(index, providers, config, app.log, probes) : undefined;
  registerRenameRoutes(app, providers, config, index);
  registerProviderRoutes(app, providers);
  registerCacheRoutes(app, cache);
  registerLibraryIndexRoutes(app, index, indexer);
  indexer?.schedule(config.scanIntervalMinutes);
  const analysis = new AnalysisJob(providers, config, app.log, probes);
  registerAnalysisRoutes(app, analysis, config.mediaRoot);
  // Un fichier réécrit par un retrait VFQ n'a plus de VFQ : sonde, lignes d'analyse et index suivent sans re-scan.
  const onStripped = (rel: string, size: number, mtimeMs: number) => {
    probes.set(rel, size, mtimeMs, 0);
    analysis.markStripped(rel, size, mtimeMs);
    index?.restat(rel, size, mtimeMs);
  };
  const minAgeMs = config.scanMinAgeMinutes * 60_000;
  const resolveVo = (rel: string) => (config.stripOtherLanguages ? resolveOriginalLanguage(providers, rel, app.log) : Promise.resolve(null));
  // Avant chaque retrait d'un lot : si l'index est périmé pour ce fichier (modifié, sonde de plus de 7 jours), il est re-sondé seul, sans re-scan.
  const prepare = index ? (rel: string) => refreshProbe(index, probes, config.mediaRoot, rel, () => resolveVo(rel)) : undefined;
  const stripBatch = new StripBatchJob((rel) => stripVideo(config.mediaRoot, rel, { minAgeMs, resolveVo }, onStripped), app.log, { ...(prepare ? { prepare } : {}), ...(index ? { errors: index } : {}) });
  registerMediaRoutes(app, config.mediaRoot, minAgeMs, stripBatch, onStripped, resolveVo, index);
  // Les runs en cours doivent finir avant la fermeture de la base.
  app.addHook('onClose', async () => {
    await Promise.all([indexer?.stop(), analysis.shutdown(), stripBatch.shutdown()]);
    cache?.close();
  });

  const publicDir = config.publicDir ?? defaultPublicDir();
  if (existsSync(publicDir)) {
    await app.register(fastifyStatic, { root: path.resolve(publicDir) });
  } else {
    app.log.warn({ publicDir }, 'Dossier public introuvable : interface web désactivée');
  }

  return app;
}
