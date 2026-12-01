import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { LibraryPathError } from '../../core/library.js';
import { parseFilename } from '../../core/parser/parseFilename.js';
import type { Indexer } from '../indexer.js';
import type { ErrorKind, LibraryIndex } from '../libraryIndex.js';

/** Chemin relatif à MEDIA_ROOT, sans `..`, sans segment vide ni chemin absolu (le fichier peut ne plus exister : pas de realpath). */
export const isRelPath = (p: string): boolean =>
  !p.includes('\0') && !path.isAbsolute(p) && !/^[a-zA-Z]:/.test(p) && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

const pathsBody = {
  type: 'object',
  required: ['paths'],
  properties: { paths: { type: 'array', minItems: 1, maxItems: 1000, items: { type: 'string', minLength: 1, maxLength: 2048 } } },
} as const;

/** Périmètre optionnel des listes : dossier (ou fichier) relatif à MEDIA_ROOT. */
const prefixProp = { type: 'string', minLength: 1, maxLength: 2048 } as const;
const badPrefix = (prefix: string | undefined): boolean => prefix !== undefined && !isRelPath(prefix);

const kindQuery = { type: 'object', properties: { kind: { type: 'string', enum: ['strip', 'rename'] } } } as const;

export function registerLibraryIndexRoutes(app: FastifyInstance, index: LibraryIndex | undefined, indexer: Indexer | undefined): void {
  if (!index || !indexer) {
    app.all('/api/index/*', async (_request, reply) =>
      reply.code(503).send({ error: "Index de la bibliothèque indisponible : aucune base de données configurée." }),
    );
    return;
  }

  // Route isolée : un `Content-Type: application/json` avec corps vide (bouton de l'UI, curl -X POST) est accepté, comme un POST sans corps.
  // Les autres routes gardent le parseur JSON strict.
  void app.register(async (scoped) => {
    const parseJson = scoped.getDefaultJsonParser('error', 'error');
    scoped.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) =>
      body === '' ? done(null, undefined) : parseJson(request, body as string, done),
    );
    // Corps optionnel `{ paths }` : scan ciblé (1 à 100 dossiers ou fichiers vidéo relatifs à MEDIA_ROOT, tous validés avant de démarrer) ; sans `paths`, scan des dossiers enregistrés.
    scoped.post<{ Body: { paths?: unknown } | undefined }>('/api/index/scan', async (request, reply) => {
      const paths = request.body?.paths;
      if (paths === undefined) return reply.code(202).send({ started: indexer.start() });
      if (!Array.isArray(paths) || paths.length < 1 || paths.length > 100 || !paths.every((p) => typeof p === 'string' && p.length <= 2048 && isRelPath(p))) {
        return reply.code(400).send({ error: '`paths` : 1 à 100 chemins relatifs à la racine.' });
      }
      try {
        return reply.code(202).send({ started: indexer.start(await indexer.resolveTargets(paths as string[])) });
      } catch (err) {
        if (err instanceof LibraryPathError) return reply.code(400).send({ error: err.message });
        throw err;
      }
    });
    scoped.post<{ Querystring: { kind?: ErrorKind } }>('/api/index/errors/dismiss', { schema: { querystring: kindQuery } }, async (request) => ({
      dismissed: index.dismissErrors(request.query.kind),
    }));
  });

  app.get('/api/index/folders', async () => ({
    available: await indexer.availableFolders(),
    selected: indexer.scanFolders(),
  }));

  // Liste vide = tout scanner. Les noms doivent exister à la racine (pas de chemin, pas de `..`).
  app.put<{ Body: { folders: string[] } }>(
    '/api/index/folders',
    { schema: { body: { type: 'object', required: ['folders'], properties: { folders: { type: 'array', maxItems: 500, items: { type: 'string', minLength: 1, maxLength: 255 } } } } } },
    async (request, reply) => {
      const available = await indexer.availableFolders();
      const unknown = request.body.folders.filter((f) => !available.includes(f));
      if (unknown.length > 0) return reply.code(400).send({ error: `Dossier(s) introuvable(s) à la racine : ${unknown.join(', ')}.` });
      index.setScanFolders(request.body.folders);
      return { selected: request.body.folders };
    },
  );

  // Bibliothèques affichées dans la barre latérale : simple préférence d'affichage (aucune route de données n'est filtrée) ; liste vide = toutes.
  app.get('/api/index/visible-libraries', async () => ({
    available: await indexer.availableFolders(),
    selected: index.getVisibleLibraries(),
  }));

  app.put<{ Body: { libraries: string[] } }>(
    '/api/index/visible-libraries',
    { schema: { body: { type: 'object', required: ['libraries'], properties: { libraries: { type: 'array', maxItems: 500, items: { type: 'string', minLength: 1, maxLength: 255 } } } } } },
    async (request, reply) => {
      const available = await indexer.availableFolders();
      const unknown = request.body.libraries.filter((l) => !available.includes(l));
      if (unknown.length > 0) return reply.code(400).send({ error: `Bibliothèque(s) introuvable(s) à la racine : ${unknown.join(', ')}.` });
      index.setVisibleLibraries(request.body.libraries);
      return { selected: request.body.libraries };
    },
  );

  app.get('/api/index/status', async () => ({
    running: indexer.running,
    counts: index.counts(),
    clean: index.cleanCounts(),
    errors: index.errorCounts(),
    lastRunAt: indexer.lastRunAt,
    lastError: indexer.lastError,
    tooRecent: indexer.tooRecent,
    ...indexer.progress,
  }));

  app.get<{ Querystring: { state: 'to_rename' | 'no_match' | 'conflict' | 'duplicate' | 'ignored'; cursor?: string; limit: number; prefix?: string } }>(
    '/api/index/items',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['state'],
          properties: {
            state: { type: 'string', enum: ['to_rename', 'no_match', 'conflict', 'duplicate', 'ignored'] },
            cursor: { type: 'string', minLength: 1, maxLength: 4096 },
            limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200 },
            prefix: prefixProp,
          },
        },
      },
    },
    async (request, reply) => {
      if (badPrefix(request.query.prefix)) return reply.code(400).send({ error: 'Chemin invalide.' });
      return index.list(request.query.state, request.query.cursor, request.query.limit, request.query.prefix);
    },
  );

  // Carte (fournisseur, id, dossier) : non vide et bornée, comme tout ce qui vient de l'URL.
  const groupQuery = {
    querystring: {
      type: 'object',
      required: ['provider', 'id', 'folder'],
      properties: { provider: { type: 'string', minLength: 1, maxLength: 16 }, id: { type: 'string', minLength: 1, maxLength: 64 }, folder: { type: 'string', minLength: 1, maxLength: 2048 } },
    },
  };

  // Accueil : la bibliothèque par carte, soit un dossier du NAS par groupe (affiches côté client via /api/poster) ; les moins sûres d'abord.
  app.get('/api/index/library', async () => ({ groups: index.groups().sort((a, b) => a.lowest - b.lowest || a.title.localeCompare(b.title)) }));

  app.get<{ Querystring: { provider: string; id: string; folder: string } }>(
    '/api/index/library/files',
    { schema: groupQuery },
    async (request) => ({ files: index.groupFiles(request.query.provider, request.query.id, request.query.folder) }),
  );

  // Page détail d'un titre : ses fichiers avec saison et épisodes lus dans le nom ; les pistes d'un fichier se lisent à la demande (/api/media/tracks).
  app.get<{ Querystring: { provider: string; id: string; folder: string } }>(
    '/api/index/library/episodes',
    { schema: groupQuery },
    async (request) => {
      const files = index.groupDetails(request.query.provider, request.query.id, request.query.folder).map(({ destination, ...f }) => {
        const { season, episodes } = parseFilename(f.path);
        return { ...f, season: season ?? null, episodes, ...(destination ? { destination } : {}) };
      });
      // Films et fichiers sans saison en dernier ; sinon saison puis premier épisode.
      files.sort((a, b) => (a.season ?? 1e9) - (b.season ?? 1e9) || (a.episodes[0] ?? 0) - (b.episodes[0] ?? 0) || (a.path < b.path ? -1 : 1));
      return { files };
    },
  );

  // Section Nettoyer : lit l'index (rempli par le scan), jamais le disque.
  app.get<{ Querystring: { cursor?: string; limit: number; prefix?: string } }>(
    '/api/index/clean',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            cursor: { type: 'string', minLength: 1, maxLength: 4096 },
            limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200 },
            prefix: prefixProp,
          },
        },
      },
    },
    async (request, reply) => {
      if (badPrefix(request.query.prefix)) return reply.code(400).send({ error: 'Chemin invalide.' });
      const { cursor, limit, prefix } = request.query;
      return { ...index.listClean(cursor, limit, prefix), counts: index.cleanCounts(false, prefix) };
    },
  );

  // Dernières erreurs d'un lot (retrait ou renommage) ; `paths` : les chemins à renvoyer tels quels aux routes de retrait / de plan pour réessayer.
  app.get<{ Querystring: { kind?: ErrorKind } }>('/api/index/errors', { schema: { querystring: kindQuery } }, async (request) => {
    const items = index.listErrors(request.query.kind);
    return { items, paths: items.map((e) => e.path) };
  });

  for (const [name, ignored] of [['ignore', true], ['unignore', false]] as const) {
    app.post<{ Body: { paths: string[] } }>(`/api/index/${name}`, { schema: { body: pathsBody } }, async (request, reply) => {
      if (!request.body.paths.every(isRelPath)) return reply.code(400).send({ error: 'Chemin invalide.' });
      return { updated: index.setIgnored(request.body.paths, ignored) };
    });
  }
}
