import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ApiCache } from '../src/api/cache.js';
import type { MetadataProvider } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';
import { Indexer } from '../src/server/indexer.js';
import { LibraryIndex } from '../src/server/libraryIndex.js';

let app: FastifyInstance;
afterEach(() => app.close());

const choice = { provider: 'tmdb', id: '42', title: 'Le Bon Titre', year: 2001, type: 'movie' } as const;
const SRC = 'Films/Inconnu.2001.mkv';
const DEST = 'Films/Le Bon Titre (2001).mkv';

/** Fournisseur factice : la recherche automatique renvoie toujours une autre fiche (id `auto`) et compte ses appels. */
async function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'mf-choice-'));
  mkdirSync(path.join(root, 'Films'));
  writeFileSync(path.join(root, SRC), 'x');
  for (const f of ['Autre.1999', 'Old', 'Old2']) writeFileSync(path.join(root, `Films/${f}.mkv`), 'x'); // `Autre` garde l'index non vide quand SRC disparaît
  const searches = { n: 0 };
  const tmdb: MetadataProvider = {
    id: 'tmdb',
    label: 'TMDb',
    isConfigured: () => true,
    supports: () => true,
    search: async (q) => {
      searches.n++;
      return [{ provider: 'tmdb', id: 'auto', title: q.title, type: 'movie', ...(q.year ? { year: q.year } : {}) }];
    },
  };
  const registry = new ProviderRegistry([tmdb]);
  const cache = new ApiCache(':memory:');
  const config = loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0' });
  app = await buildApp({ config, registry, cache });
  const index = new LibraryIndex(cache.db); // même base que l'application
  const indexer = new Indexer(index, registry, config, { warn: () => {}, error: () => {} });
  const scan = async () => {
    expect(indexer.start()).toBe(true);
    await indexer.idle();
  };
  const row = (p: string) => cache.db.prepare('SELECT state, match_json FROM files WHERE path = ?').get(p) as { state: string; match_json: string } | undefined;
  const matchId = (p: string) => (JSON.parse(row(p)!.match_json) as { id: string }).id;
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload });
  const rename = (from: string, to: string, undo = false) => post('/api/rename/apply', { operations: [{ from, to }], undo });
  return { root, index, db: cache.db, scan, row, matchId, post, rename, searches };
}

describe('association choisie à la main : conservation', () => {
  it('le choix est mémorisé par chemin, suit le renommage (et son annulation) et s’applique au scan sans recherche', async () => {
    const { index, scan, matchId, post, rename, searches } = await setup();
    await scan();
    expect(matchId(SRC)).toBe('auto');

    expect((await post('/api/rename/plan', { files: [SRC], choice })).statusCode).toBe(200);
    expect(index.choices([SRC]).get(SRC)).toEqual(choice);

    expect((await rename(SRC, DEST)).json().results[0].status).toBe('renamed');
    expect(index.choices([SRC, DEST])).toEqual(new Map([[DEST, choice]]));

    const before = searches.n;
    await scan();
    expect(searches.n).toBe(before); // le nouveau fichier est planifié avec le choix : aucune recherche
    expect(matchId(DEST)).toBe('42');

    // Annulation : le choix revient sur l'ancien nom.
    expect((await rename(DEST, SRC, true)).json().results[0].status).toBe('renamed');
    expect(index.choices([SRC, DEST])).toEqual(new Map([[SRC, choice]]));
    await scan();
    expect(matchId(SRC)).toBe('42');
  });

  it('un renommage écrase le choix déjà présent sur la destination ; sans choix à la source, celui de la destination disparaît', async () => {
    const { root, index, scan, post, rename } = await setup();
    await scan();
    // Choix périmés : ces deux fichiers ont disparu du disque (sans re-scan) mais gardent leur ligne d'index et leur choix.
    await post('/api/rename/plan', { files: ['Films/Old.mkv', 'Films/Old2.mkv'], choice: { ...choice, id: '7', title: 'Périmé' } });
    unlinkSync(path.join(root, 'Films/Old.mkv'));
    unlinkSync(path.join(root, 'Films/Old2.mkv'));

    await post('/api/rename/plan', { files: [SRC], choice });
    expect((await rename(SRC, 'Films/Old.mkv')).json().results[0].status).toBe('renamed');
    expect(index.choices(['Films/Old.mkv']).get('Films/Old.mkv')).toEqual(choice);

    expect((await rename('Films/Autre.1999.mkv', 'Films/Old2.mkv')).json().results[0].status).toBe('renamed'); // sans choix
    expect(index.choices(['Films/Old2.mkv']).size).toBe(0);
  });

  it('un fichier modifié (taille/date) garde son choix au re-scan', async () => {
    const { root, scan, matchId, post, searches } = await setup();
    await scan();
    await post('/api/rename/plan', { files: [SRC], choice });
    writeFileSync(path.join(root, SRC), 'contenu plus long');
    const before = searches.n;
    await scan();
    expect(matchId(SRC)).toBe('42');
    expect(searches.n).toBe(before);
  });

  it('un nouveau choix remplace le précédent', async () => {
    const { index, scan, post } = await setup();
    await scan();
    await post('/api/rename/plan', { files: [SRC], choice });
    await post('/api/rename/plan', { files: [SRC], choice: { ...choice, id: '43', title: 'Autre Titre' } });
    expect(index.choices([SRC]).get(SRC)).toMatchObject({ id: '43', title: 'Autre Titre' });
  });

  it('un fichier disparu perd son choix ; un fichier seulement ignoré le garde', async () => {
    const { root, index, scan, post } = await setup();
    await scan();
    await post('/api/rename/plan', { files: [SRC, 'Films/Autre.1999.mkv'], choice });
    index.setIgnored(['Films/Autre.1999.mkv'], true);
    unlinkSync(path.join(root, SRC));
    await scan();
    expect(index.choices([SRC, 'Films/Autre.1999.mkv']).has(SRC)).toBe(false);
    expect(index.choices(['Films/Autre.1999.mkv']).get('Films/Autre.1999.mkv')).toEqual(choice);
  });

  it('un lot mêlant deux choix différents et un fichier sans choix : chacun garde le sien', async () => {
    const { db, scan, matchId, post } = await setup();
    await scan();
    await post('/api/rename/plan', { files: [SRC, 'Films/Old.mkv'], choice });
    await post('/api/rename/plan', { files: ['Films/Old2.mkv'], choice: { ...choice, id: '7', title: 'Autre Choix' } });
    db.exec("UPDATE files SET state = 'pending'");
    await scan();
    expect([SRC, 'Films/Old.mkv', 'Films/Old2.mkv', 'Films/Autre.1999.mkv'].map(matchId)).toEqual(['42', '42', '7', 'auto']);
  });

  it('un choix sur un fichier absent de l’index n’est pas enregistré', async () => {
    const { index, post } = await setup(); // pas de scan : l'index est vide
    expect((await post('/api/rename/plan', { files: [SRC], choice })).statusCode).toBe(200);
    expect(index.choices([SRC]).size).toBe(0);
  });
});
