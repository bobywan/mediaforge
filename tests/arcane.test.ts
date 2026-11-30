import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaMatch, MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { applyRenames } from '../src/core/rename.js';
import { Indexer } from '../src/server/indexer.js';
import { LibraryIndex } from '../src/server/libraryIndex.js';
import { planFiles } from '../src/server/planService.js';

// Régression « Arcane saison 2 » : le fournisseur ne donne aucun titre d'épisode et un résultat de type film
// (ou un gabarit sans numéros) faisait proposer le même nom (`Arcanes (2025)`) pour plusieurs épisodes.
const EPISODES = [1, 2, 3].map((n) => `Series/Arcanes/Arcanes - 2x0${n}.mkv`);
const log = { warn: () => {}, error: () => {} };

let tmp: string;
let n = 0;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'mf-arc-'));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

async function tree(files: string[]): Promise<string> {
  const root = path.join(tmp, `t${n++}`);
  for (const f of files) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), 'x');
  }
  return root;
}

/** `type` : ce que le fournisseur répond pour « Arcanes » ; jamais de `getEpisode` (aucun titre d'épisode). */
const registry = (type: 'movie' | 'series') =>
  new ProviderRegistry(
    (['tmdb', 'tvmaze', 'anidb', 'omdb'] as const).map(
      (id): MetadataProvider => ({
        id: id as ProviderId,
        label: id,
        isConfigured: () => id === 'tmdb',
        supports: () => true,
        search: async (): Promise<MediaMatch[]> => [{ provider: id, id: 'a1', title: 'Arcanes', year: 2025, type }],
      }),
    ),
  );

const cfg = (root: string, env: Record<string, string> = {}) => loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0', ...env });

describe('Arcane : épisodes sans titre fournisseur', () => {
  it('résultat série : destinations distinctes avec saison et épisode (déjà bien nommés : ok)', async () => {
    const root = await tree(EPISODES);
    const { items } = await planFiles(registry('series'), cfg(root), EPISODES, 'auto', log);
    expect(items.map((i) => i.destination)).toEqual(EPISODES);
    expect(new Set(items.map((i) => i.destination)).size).toBe(3);
    expect(items.every((i) => i.status === 'unchanged')).toBe(true);
  });

  it('résultat film pour des noms d’épisode : error, jamais de destination commune', async () => {
    const root = await tree(EPISODES);
    const { items } = await planFiles(registry('movie'), cfg(root), EPISODES, 'auto', log);
    for (const i of items) {
      expect(i.status).toBe('error');
      expect(i.destination).toBeUndefined();
      expect(i.message).toMatch(/épisode/);
    }
  });

  it('gabarit d’épisode sans saison ni épisode : error, même avec un résultat série', async () => {
    const root = await tree(EPISODES);
    const { items } = await planFiles(registry('series'), cfg(root, { EPISODE_FORMAT: 'Series/{title}/{title} ({year})' }), EPISODES, 'auto', log);
    for (const i of items) {
      expect(i.status).toBe('error');
      expect(i.message).toMatch(/saison|épisode/);
    }
  });

  it('gabarit qui ne garde que le titre d’épisode (vide ici) : error', async () => {
    const root = await tree(EPISODES);
    const { items } = await planFiles(registry('series'), cfg(root, { EPISODE_FORMAT: 'Series/{title}/{episodeTitle}' }), EPISODES, 'auto', log);
    expect(items.every((i) => i.status === 'error')).toBe(true);
  });

  it('index : jamais de doublon proposé ni de to_rename vers une destination commune', async () => {
    for (const [type, env] of [['movie', {}], ['series', { EPISODE_FORMAT: 'Series/{title}/{title} ({year})' }]] as const) {
      const root = await tree(EPISODES);
      const db = new DatabaseSync(':memory:');
      const index = new LibraryIndex(db);
      const indexer = new Indexer(index, registry(type), cfg(root, env), log);
      expect(indexer.start()).toBe(true);
      await indexer.idle();
      const counts = index.counts();
      expect(counts.duplicate + counts.to_rename + counts.conflict, type).toBe(0);
      expect(counts.no_match, type).toBe(3);
    }
  });

  it('index : résultat série correct, les 3 épisodes sont ok avec des destinations distinctes', async () => {
    const root = await tree(EPISODES);
    const db = new DatabaseSync(':memory:');
    const index = new LibraryIndex(db);
    const indexer = new Indexer(index, registry('series'), cfg(root), log);
    indexer.start();
    await indexer.idle();
    expect(index.counts()).toMatchObject({ ok: 3, duplicate: 0 });
  });
});

describe('applyRenames : destination commune dans une même requête', () => {
  it('refuse les deux opérations (casse ignorée) et ne déplace rien', async () => {
    const root = await tree(['v/a.mkv', 'v/b.mkv', 'v/c.mkv']);
    const results = await applyRenames(root, [
      { from: 'v/a.mkv', to: 'Films/Arcanes (2025).mkv' },
      { from: 'v/b.mkv', to: 'films/ARCANES (2025).mkv' },
      { from: 'v/c.mkv', to: 'Films/Autre (2025).mkv' },
    ]);
    expect(results.map((r) => r.status)).toEqual(['error', 'error', 'renamed']);
    expect(results[0]?.error).toMatch(/même destination/i);
    const { readdir } = await import('node:fs/promises');
    expect((await readdir(path.join(root, 'v'))).sort()).toEqual(['a.mkv', 'b.mkv']);
  });

  it('une erreur sur un élément n’arrête pas la suite (source absente, puis un renommage valide)', async () => {
    const root = await tree(['v/ok.mkv']);
    const results = await applyRenames(root, [
      { from: 'v/absent.mkv', to: 'X/absent.mkv' },
      { from: 'v/ok.mkv', to: 'X/ok.mkv' },
    ]);
    expect(results.map((r) => r.status)).toEqual(['error', 'renamed']);
    expect(results[0]?.error).not.toContain(root);
  });
});
