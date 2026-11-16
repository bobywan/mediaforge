import { describe, expect, it } from 'vitest';
import { HttpError, fetchJson } from '../../src/utils/http.js';
import { mockFetch } from './helpers.js';

describe('fetchJson', () => {
  it('réessaie sur une erreur 500 puis réussit', async () => {
    const fetch = mockFetch([{ status: 500, body: {} }, { body: { ok: true } }]);
    expect(await fetchJson('https://x.test/a', { fetch, retryDelayMs: 1 })).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('ne réessaie pas sur un 404', async () => {
    const fetch = mockFetch([{ status: 404, body: {} }, { body: {} }]);
    await expect(fetchJson('https://x.test/a', { fetch, retryDelayMs: 1 })).rejects.toMatchObject({
      status: 404,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('abandonne après les nouvelles tentatives', async () => {
    const fetch = mockFetch([{ status: 503, body: {} }, { status: 503, body: {} }, { status: 503, body: {} }]);
    await expect(fetchJson('https://x.test/a', { fetch, retryDelayMs: 1 })).rejects.toBeInstanceOf(HttpError);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
