import 'dotenv/config';
import path from 'node:path';
import { ApiCache } from './api/cache.js';
import { loadConfig } from './config/env.js';
import { buildApp } from './server/app.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const cache = new ApiCache(path.join(config.dataDir, 'mediaforge.db'));
  const app = await buildApp({ config, cache });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Arrêt du serveur');
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
