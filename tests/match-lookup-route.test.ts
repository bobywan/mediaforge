import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { MediaMatch, MetadataProvider, ProviderId } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';

const movie: MediaMatch = { provider: 'tmdb', id: '1352086', title: 'Les Duos impossibles', type: 'movie', year: 2025, posterUrl: 'http://img/p.jpg' };

/** `getById` retrouve `movie` (id 1352086) ; l'id 404 est inconnu, l'id 500 fait échouer le fournisseur. */
function fake(id: ProviderId, opts: { configured?: boolean; withGetById?: boolean } = {}): MetadataProvider {
  return {
    id,
    label: id === 'tmdb' ? 'TMDb' : 'TVmaze',
    isConfigured: () => opts.configured ?? true,
    supports: () => true,
    search: async () => [],
    ...(opts.withGetById === false
      ? {}
      : {
          getById: async (pid: string, type: 'movie' | 'series') => {
            if (pid === '500') throw new Error('boom');
            return pid === movie.id && id === 'tmdb' && type === 'movie' ? movie : null;
          },
        }),
  };
}

let app: FastifyInstance;
let notConfigured: FastifyInstance;
let noGetById: FastifyInstance;
const lookup = (a: FastifyInstance, url: unknown) => a.inject({ method: 'POST', url: '/api/match/lookup', payload: { url } });

beforeAll(async () => {
  const config = loadConfig({ LOG_LEVEL: 'silent' });
  app = await buildApp({ config, registry: new ProviderRegistry([fake('tmdb'), fake('tvmaze')]) });
  notConfigured = await buildApp({ config, registry: new ProviderRegistry([fake('tmdb', { configured: false }), fake('tvmaze')]) });
  noGetById = await buildApp({ config, registry: new ProviderRegistry([fake('tmdb', { withGetById: false }), fake('tvmaze')]) });
});
afterAll(async () => {
  await Promise.all([app.close(), notConfigured.close(), noGetById.close()]);
});

describe('POST /api/match/lookup', () => {
  it('renvoie la fiche sous la forme des éléments de /api/match', async () => {
    const res = await lookup(app, 'https://www.themoviedb.org/movie/1352086-les-duos-impossibles?language=fr');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ match: movie });
  });

  it('400 pour un lien non reconnu', async () => {
    for (const url of ['https://example.com/movie/1', 'Game of Thrones', 'https://www.themoviedb.org/person/1-x']) {
      const res = await lookup(app, url);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Lien non reconnu : colle une adresse de fiche TMDb (film ou série) ou TVmaze.' });
    }
  });

  it('400 pour un corps invalide (url vide, trop longue, absente)', async () => {
    expect((await lookup(app, '')).statusCode).toBe(400);
    expect((await lookup(app, 'https://www.themoviedb.org/movie/1' + 'x'.repeat(2048))).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/match/lookup', payload: {} })).statusCode).toBe(400);
  });

  it('400 si le fournisseur n’est pas configuré ou ne sait pas lire par id', async () => {
    const a = await lookup(notConfigured, 'https://www.themoviedb.org/movie/1352086');
    expect(a.statusCode).toBe(400);
    expect(a.json().error).toContain('TMDb');
    const b = await lookup(noGetById, 'https://www.themoviedb.org/movie/1352086');
    expect(b.statusCode).toBe(400);
    expect(b.json().error).toContain('TMDb');
  });

  it('404 si la fiche est introuvable chez le fournisseur', async () => {
    const res = await lookup(app, 'https://www.themoviedb.org/movie/404');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Fiche introuvable chez TMDb.' });
    expect((await lookup(app, 'https://www.tvmaze.com/shows/82/x')).json()).toEqual({ error: 'Fiche introuvable chez TVmaze.' });
  });

  it('502 si le fournisseur échoue', async () => {
    const res = await lookup(app, 'https://www.themoviedb.org/movie/500');
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toContain('TMDb');
  });
});
