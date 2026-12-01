import path from 'node:path';
import type { FastifyInstance } from 'fastify';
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

const kindQuery = { type: 'object', properties: { kind: { type: 'string', enum: ['strip', 'rename'] } } } as const;

export function registerLibraryIndexRoutes(app: FastifyInstance, index: LibraryIndex | undefined, indexer: Indexer | undefined): void {
  if (!index || !indexer) {
    app.all('/api/index/*', async (_request, reply) =>
      reply.code(503).send({ error: "Index de la bibliothèque indisponible : aucune base de données configurée." }),
    );
    return;
  }

  // Route isolée : le corps est ignoré, donc un `Content-Type: application/json` avec corps vide (bouton de l'UI, curl -X POST) est accepté.
  // Les autres routes gardent le parseur JSON strict.
  void app.register(async (scoped) => {
    scoped.addContentTypeParser('application/json', (_request, _payload, done) => done(null, undefined));
    scoped.post('/api/index/scan', async (_request, reply) => reply.code(202).send({ started: indexer.start() }));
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

  app.get<{ Querystring: { state: 'to_rename' | 'no_match' | 'conflict' | 'duplicate' | 'ignored'; cursor?: string; limit: number } }>(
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
          },
        },
      },
    },
    async (request) => index.list(request.query.state, request.query.cursor, request.query.limit),
  );

  // Association (fournisseur, id) : non vide et bornée, comme tout ce qui vient de l'URL.
  const groupQuery = { querystring: { type: 'object', required: ['provider', 'id'], properties: { provider: { type: 'string', minLength: 1, maxLength: 16 }, id: { type: 'string', minLength: 1, maxLength: 64 } } } };

  // Accueil : la bibliothèque par association (affiches côté client via /api/poster) ; les moins sûres d'abord.
  app.get('/api/index/library', async () => ({ groups: index.groups().sort((a, b) => a.lowest - b.lowest || a.title.localeCompare(b.title)) }));

  app.get<{ Querystring: { provider: string; id: string } }>(
    '/api/index/library/files',
    { schema: groupQuery },
    async (request) => ({ files: index.groupFiles(request.query.provider, request.query.id) }),
  );

  // Page détail d'un titre : ses fichiers avec saison et épisodes lus dans le nom ; les pistes d'un fichier se lisent à la demande (/api/media/tracks).
  app.get<{ Querystring: { provider: string; id: string } }>(
    '/api/index/library/episodes',
    { schema: groupQuery },
    async (request) => {
      const files = index.groupDetails(request.query.provider, request.query.id).map(({ destination, ...f }) => {
        const { season, episodes } = parseFilename(f.path);
        return { ...f, season: season ?? null, episodes, ...(destination ? { destination } : {}) };
      });
      // Films et fichiers sans saison en dernier ; sinon saison puis premier épisode.
      files.sort((a, b) => (a.season ?? 1e9) - (b.season ?? 1e9) || (a.episodes[0] ?? 0) - (b.episodes[0] ?? 0) || (a.path < b.path ? -1 : 1));
      return { files };
    },
  );

  // Section Nettoyer : lit l'index (rempli par le scan), jamais le disque.
  app.get<{ Querystring: { cursor?: string; limit: number } }>(
    '/api/index/clean',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            cursor: { type: 'string', minLength: 1, maxLength: 4096 },
            limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200 },
          },
        },
      },
    },
    async (request) => ({ ...index.listClean(request.query.cursor, request.query.limit), counts: index.cleanCounts() }),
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
