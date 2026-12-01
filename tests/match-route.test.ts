import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { MediaKind } from '../src/core/types.js';
import type { MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';

function fake(id: ProviderId, opts: { configured?: boolean; fail?: boolean; empty?: boolean } = {}): MetadataProvider {
  return {
    id,
    label: id,
    isConfigured: () => opts.configured ?? true,
    supports: (_k: MediaKind) => true,
    search: async (q) => {
      if (opts.fail) throw new Error('boom');
      if (opts.empty) return [];
      return [
        { provider: id, id: '1', title: 'Autre chose', type: 'series' },
        { provider: id, id: '2', title: q.title, type: 'series', year: 2008, posterUrl: `http://img/${id}/2.jpg` },
      ];
    },
    getEpisode: async (_sid, season, episode) => ({ season, episode, title: `Titre ${episode}` }),
  };
}

let app: FastifyInstance;
beforeAll(async () => {
  const registry = new ProviderRegistry([
    fake('tmdb', { fail: true }),
    fake('tvmaze'),
    fake('anidb', { configured: false }),
    fake('omdb', { empty: true }),
  ]);
  app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent' }), registry });
});
afterAll(() => app.close());

describe('GET /api/poster', () => {
  const get = (q: string) => app.inject({ method: 'GET', url: '/api/poster?' + q });

  it("renvoie l'affiche du résultat de même id, jamais celle d'un homonyme", async () => {
    expect((await get('provider=tvmaze&id=2&title=Heat&type=series')).json()).toEqual({ url: 'http://img/tvmaze/2.jpg' });
    expect((await get('provider=tvmaze&id=1&title=Heat&type=series')).json()).toEqual({ url: null });
    expect((await get('provider=tvmaze&id=999&title=Heat')).json()).toEqual({ url: null });
  });

  it('fournisseur non configuré ou en erreur : pas d’affiche, pas d’erreur', async () => {
    expect((await get('provider=anidb&id=2&title=Heat')).json()).toEqual({ url: null });
    expect((await get('provider=tmdb&id=2&title=Heat')).json()).toEqual({ url: null });
  });
});

const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/match', payload });

describe('POST /api/match', () => {
  it('mode auto : saute le fournisseur en erreur, classe et renvoie les épisodes', async () => {
    const res = await post({ filename: 'Breaking.Bad.S01E02.720p.mkv' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.provider).toBe('tvmaze');
    expect(body.matches[0]).toMatchObject({ id: '2', score: 1 });
    expect(body.episodes).toEqual([{ season: 1, episode: 2, title: 'Titre 2' }]);
  });

  it('fournisseur précis', async () => {
    const res = await post({ filename: 'Breaking.Bad.S01E02.mkv', provider: 'tvmaze' });
    expect(res.json().provider).toBe('tvmaze');
  });

  it('fournisseur non configuré → 400', async () => {
    const res = await post({ filename: 'x.S01E01.mkv', provider: 'anidb' });
    expect(res.statusCode).toBe(400);
  });

  it('fournisseur en erreur → 502', async () => {
    const res = await post({ filename: 'x.S01E01.mkv', provider: 'tmdb' });
    expect(res.statusCode).toBe(502);
  });

  it('fournisseur inconnu → 400 (validation)', async () => {
    const res = await post({ filename: 'x.mkv', provider: 'nope' });
    expect(res.statusCode).toBe(400);
  });

  it('film : pas de détail d’épisode', async () => {
    const res = await post({ filename: 'Heat.1995.1080p.BluRay.mkv', provider: 'tvmaze' });
    expect(res.json().episodes).toEqual([]);
  });
});
