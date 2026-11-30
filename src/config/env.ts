import { z } from 'zod';
import { DEFAULT_EPISODE_FORMAT, DEFAULT_MOVIE_FORMAT } from '../core/namer.js';

/** Une variable vide dans .env équivaut à « non définie ». */
const optionalString = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MEDIA_ROOT: z.string().default('./media'),
  DATA_DIR: z.string().default('./data'),
  // Dossiers de premier niveau à scanner, séparés par des virgules ; vide = tout MEDIA_ROOT.
  SCAN_FOLDERS: z.string().default(''),
  MAX_SCAN_DEPTH: z.coerce.number().int().min(1).max(64).default(20),
  // Max 7 jours : au-delà de 2^31 ms, setInterval se déclencherait en boucle.
  SCAN_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(10080).default(0),
  SCAN_BATCH: z.coerce.number().int().min(1).max(2000).default(200),
  // Variable vide = valeur par défaut (true).
  SCAN_DRAIN: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('true')),
  // Variable vide = valeur par défaut (10). Max 7 jours. 0 = désactivé.
  SCAN_MIN_AGE_MINUTES: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(0).max(10080).default(10)),
  // Variable vide = valeur par défaut (false).
  RENAME_KEEP_FOLDER: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('false')),
  // Variable vide = valeur par défaut (true).
  STRIP_OTHER_LANGUAGES: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('true')),
  PUBLIC_DIR: optionalString,
  MOVIE_FORMAT: optionalString,
  EPISODE_FORMAT: optionalString,
  TMDB_API_KEY: optionalString,
  TMDB_READ_TOKEN: optionalString,
  TMDB_LANGUAGE: z.string().default('fr-FR'),
  OMDB_API_KEY: optionalString,
  // Variable vide = valeur par défaut (le palier gratuit d'OMDb donne 1000 requêtes par jour).
  OMDB_DAILY_LIMIT: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(1_000_000).default(1000)),
  ANIDB_CLIENT: optionalString,
  ANIDB_CLIENT_VERSION: optionalString,
});

export interface Config {
  port: number;
  host: string;
  logLevel: z.infer<typeof schema>['LOG_LEVEL'];
  mediaRoot: string;
  dataDir: string;
  /** Noms des dossiers de premier niveau à scanner ; vide = tout. */
  scanFolders: string[];
  maxScanDepth: number;
  /** 0 = scan automatique désactivé. */
  scanIntervalMinutes: number;
  scanBatch: number;
  /** true : un run enchaîne les lots de `scanBatch` jusqu'à épuisement des fichiers à vérifier ; false : un seul lot par run. */
  scanDrain: boolean;
  /** Un fichier modifié depuis moins de ce délai (minutes) n'est ni vérifié ni renommé : il est peut-être encore en cours de téléchargement. 0 = désactivé. */
  scanMinAgeMinutes: number;
  /** true : le renommage garde le fichier dans son dossier (pas de déplacement vers Films/Series). */
  renameKeepFolder: boolean;
  /** true : le retrait de pistes enlève aussi les audio et sous-titres qui ne sont ni en VO ni en français (VO connue seulement). */
  stripOtherLanguages: boolean;
  publicDir: string | undefined;
  movieFormat: string;
  episodeFormat: string;
  tmdbApiKey: string | undefined;
  tmdbReadToken: string | undefined;
  tmdbLanguage: string;
  omdbApiKey: string | undefined;
  omdbDailyLimit: number;
  anidbClient: string | undefined;
  anidbClientVersion: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Configuration invalide (${details})`);
  }
  const e = parsed.data;
  return {
    port: e.PORT,
    host: e.HOST,
    logLevel: e.LOG_LEVEL,
    mediaRoot: e.MEDIA_ROOT,
    dataDir: e.DATA_DIR,
    scanFolders: e.SCAN_FOLDERS.split(',').map((f) => f.trim()).filter(Boolean),
    maxScanDepth: e.MAX_SCAN_DEPTH,
    scanIntervalMinutes: e.SCAN_INTERVAL_MINUTES,
    scanBatch: e.SCAN_BATCH,
    scanDrain: e.SCAN_DRAIN === 'true',
    scanMinAgeMinutes: e.SCAN_MIN_AGE_MINUTES,
    renameKeepFolder: e.RENAME_KEEP_FOLDER === 'true',
    stripOtherLanguages: e.STRIP_OTHER_LANGUAGES === 'true',
    publicDir: e.PUBLIC_DIR,
    movieFormat: e.MOVIE_FORMAT ?? DEFAULT_MOVIE_FORMAT,
    episodeFormat: e.EPISODE_FORMAT ?? DEFAULT_EPISODE_FORMAT,
    tmdbApiKey: e.TMDB_API_KEY,
    tmdbReadToken: e.TMDB_READ_TOKEN,
    tmdbLanguage: e.TMDB_LANGUAGE,
    omdbApiKey: e.OMDB_API_KEY,
    omdbDailyLimit: e.OMDB_DAILY_LIMIT,
    anidbClient: e.ANIDB_CLIENT,
    anidbClientVersion: e.ANIDB_CLIENT_VERSION,
  };
}
