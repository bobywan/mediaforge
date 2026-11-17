import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnidbProvider, DUMP_URL, parseTitles } from '../../src/api/anidb.js';

const HOUR = 3600_000;
const DUMP = [
  '# created: Sun Nov 16 04:00:00 2026',
  '# <aid>|<type>|<language>|<title>',
  '1|1|x-jat|Seikai no Monshou',
  '1|4|en|Crest of the Stars',
  '2|1|x-jat|Shingeki no Kyojin',
  '2|2|en|AoT',
  '2|4|en|Attack on Titan',
  '3|1|en|Cowboy Bebop',
  'ligne cassée',
  '4|1|x-jat|Titre | avec barre',
  '',
].join('\n');
const OTHER_DUMP = '9|1|en|Fullmetal Alchemist\n';

let dir: string;
let now: number;
const file = () => path.join(dir, 'anime-titles.dat.gz');

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'anidb-test-'));
  now = Date.now();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const gzResponse = (text: string, status = 200) => new Response(status === 200 ? gzipSync(text) : 'nope', { status });
const fetchOf = (...responses: Array<() => Response>) => {
  const queue = [...responses];
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => (queue.shift() ?? (() => gzResponse('', 500)))());
};
const provider = (fetch: ReturnType<typeof fetchOf>, extra: Partial<ConstructorParameters<typeof AnidbProvider>[0]> = {}) =>
  new AnidbProvider({ client: 'mediaforgeboby', clientVersion: '1', dataDir: dir, fetch, now: () => now, ...extra });
/** Place un dump local dont l'âge est `ageMs`. */
function seed(text: string, ageMs: number): void {
  writeFileSync(file(), gzipSync(text));
  const t = new Date(now - ageMs);
  utimesSync(file(), t, t);
}

describe('parseTitles', () => {
  it('ignore commentaires, lignes cassées et garde les « | » du titre', () => {
    const titles = parseTitles(DUMP);
    expect(titles.map((t) => t.id)).toEqual(['1', '2', '3', '4']);
    expect(titles.find((t) => t.id === '4')?.main).toBe('Titre | avec barre');
    expect(titles.find((t) => t.id === '2')).toMatchObject({ main: 'Shingeki no Kyojin' });
    expect(titles.find((t) => t.id === '2')?.names.map((n) => n.raw)).toEqual(['Shingeki no Kyojin', 'AoT', 'Attack on Titan']);
  });
});

describe('AnidbProvider', () => {
  it('n\'est configuré que si le client est défini', () => {
    expect(new AnidbProvider({ dataDir: dir }).isConfigured()).toBe(false);
    expect(new AnidbProvider({ client: '  ', dataDir: dir }).isConfigured()).toBe(false);
    expect(provider(fetchOf()).isConfigured()).toBe(true);
  });

  it('télécharge le dump avec le bon User-Agent, le stocke dans le dossier de données et cherche par alias', async () => {
    const fetch = fetchOf(() => gzResponse(DUMP));
    const matches = await provider(fetch).search({ title: 'Attack on Titan', kind: 'anime' });

    expect(matches).toEqual([
      { provider: 'anidb', id: '2', title: 'Shingeki no Kyojin', originalTitle: 'Attack on Titan', type: 'series' },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(DUMP_URL);
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('user-agent')).toContain('mediaforgeboby/1');
    expect(existsSync(file())).toBe(true);
    expect(existsSync(`${file()}.tmp`)).toBe(false);
  });

  it('classe les candidats par similarité et écarte les titres sans rapport', async () => {
    const fetch = fetchOf(() => gzResponse(DUMP));
    const p = provider(fetch);
    const exact = await p.search({ title: 'cowboy bebop', kind: 'anime' });
    expect(exact.map((m) => m.id)).toEqual(['3']);
    expect(exact[0]).not.toHaveProperty('originalTitle');
    expect((await p.search({ title: 'Shingeki no Kyojn', kind: 'anime' })).map((m) => m.id)).toEqual(['2']); // faute de frappe
    expect(await p.search({ title: 'Zzzzzz Qqqq', kind: 'anime' })).toEqual([]);
    expect(await p.search({ title: '!!!', kind: 'anime' })).toEqual([]);
  });

  it('n\'appelle pas le réseau si le fichier local a moins de 24 h', async () => {
    seed(DUMP, 23 * HOUR);
    const fetch = fetchOf();
    const matches = await provider(fetch).search({ title: 'Cowboy Bebop', kind: 'anime' });
    expect(matches.map((m) => m.id)).toEqual(['3']);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('re-télécharge un fichier de plus de 24 h, une seule fois même en recherches concurrentes', async () => {
    seed(DUMP, 25 * HOUR);
    const fetch = fetchOf(() => gzResponse(OTHER_DUMP));
    const p = provider(fetch);
    const [a, b] = await Promise.all([
      p.search({ title: 'Fullmetal Alchemist', kind: 'anime' }),
      p.search({ title: 'Fullmetal Alchemist', kind: 'anime' }),
    ]);
    expect(a.map((m) => m.id)).toEqual(['9']);
    expect(b).toEqual(a);
    await p.search({ title: 'Fullmetal Alchemist', kind: 'anime' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(readFileSync(file()).length).toBeGreaterThan(0);
  });

  it('retombe sur l\'ancien fichier si le téléchargement échoue, sans réessayer avant plusieurs heures', async () => {
    seed(DUMP, 30 * HOUR);
    const fetch = fetchOf(() => gzResponse('', 500), () => gzResponse(OTHER_DUMP));
    const p = provider(fetch);

    expect((await p.search({ title: 'Cowboy Bebop', kind: 'anime' })).map((m) => m.id)).toEqual(['3']);
    now += HOUR;
    expect((await p.search({ title: 'Cowboy Bebop', kind: 'anime' })).map((m) => m.id)).toEqual(['3']);
    expect(fetch).toHaveBeenCalledTimes(1);

    now += 6 * HOUR; // au-delà du délai : une nouvelle tentative est permise
    expect((await p.search({ title: 'Fullmetal Alchemist', kind: 'anime' })).map((m) => m.id)).toEqual(['9']);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('sans ancien fichier, échoue avec une erreur claire et ne réessaie pas (même après redémarrage)', async () => {
    const fetch = fetchOf(() => gzResponse('', 503));
    const p = provider(fetch);
    await expect(p.search({ title: 'Cowboy Bebop', kind: 'anime' })).rejects.toThrow(/AniDB.*titres/i);
    await expect(p.search({ title: 'Cowboy Bebop', kind: 'anime' })).rejects.toThrow(/AniDB.*titres/i);
    expect(fetch).toHaveBeenCalledTimes(1);

    const restarted = provider(fetch);
    await expect(restarted.search({ title: 'Cowboy Bebop', kind: 'anime' })).rejects.toThrow(/AniDB/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('ne relance jamais sur une erreur 4xx (ban) et attend 24 h', async () => {
    seed(DUMP, 30 * HOUR);
    const fetch = fetchOf(() => gzResponse('', 403), () => gzResponse(OTHER_DUMP));
    const p = provider(fetch);
    await p.search({ title: 'Cowboy Bebop', kind: 'anime' });
    expect(fetch).toHaveBeenCalledTimes(1); // pas de nouvelle tentative immédiate

    now += 12 * HOUR;
    await p.search({ title: 'Cowboy Bebop', kind: 'anime' });
    expect(fetch).toHaveBeenCalledTimes(1);

    now += 13 * HOUR;
    await p.search({ title: 'Cowboy Bebop', kind: 'anime' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('une erreur réseau compte comme un échec mémorisé', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const p = new AnidbProvider({ client: 'c', dataDir: dir, fetch, now: () => now });
    await expect(p.search({ title: 'x', kind: 'anime' })).rejects.toThrow(/AniDB/);
    await expect(p.search({ title: 'x', kind: 'anime' })).rejects.toThrow(/AniDB/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuse un dump illisible ou vide et conserve l\'ancien fichier', async () => {
    seed(DUMP, 30 * HOUR);
    const before = readFileSync(file());
    const fetch = fetchOf(() => new Response('<html>banned</html>', { status: 200 }));
    const matches = await provider(fetch).search({ title: 'Cowboy Bebop', kind: 'anime' });
    expect(matches.map((m) => m.id)).toEqual(['3']);
    expect(readFileSync(file()).equals(before)).toBe(true);

    const empty = fetchOf(() => gzResponse('# rien\n'));
    seed(DUMP, 30 * HOUR);
    now += 100 * HOUR; // le marqueur d'échec précédent est expiré
    await provider(empty).search({ title: 'Cowboy Bebop', kind: 'anime' });
    expect(readFileSync(file()).equals(before)).toBe(true);
  });

  it('un fichier local frais mais corrompu ne bloque pas la recherche pendant 24 h : re-téléchargement', async () => {
    writeFileSync(file(), 'ceci n\'est pas du gzip');
    const fetch = fetchOf(() => gzResponse(DUMP));
    const matches = await provider(fetch).search({ title: 'Cowboy Bebop', kind: 'anime' });
    expect(matches.map((m) => m.id)).toEqual(['3']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('un fichier local vide (0 octet) est traité comme absent', async () => {
    writeFileSync(file(), '');
    const fetch = fetchOf(() => gzResponse(DUMP));
    expect((await provider(fetch).search({ title: 'Cowboy Bebop', kind: 'anime' })).map((m) => m.id)).toEqual(['3']);
  });

  it('un fichier .failed illisible ou non numérique est ignoré (téléchargement tenté)', async () => {
    writeFileSync(`${file()}.failed`, String(now + 100 * HOUR));
    chmodSync(`${file()}.failed`, 0o000); // illisible
    const fetch = fetchOf(() => gzResponse(DUMP));
    expect((await provider(fetch).search({ title: 'Cowboy Bebop', kind: 'anime' })).map((m) => m.id)).toEqual(['3']);
    rmSync(`${file()}.failed`, { force: true });

    writeFileSync(`${file()}.failed`, 'n\'importe quoi');
    const fetch2 = fetchOf(() => gzResponse(DUMP));
    seed(DUMP, 30 * HOUR);
    expect((await provider(fetch2).search({ title: 'Cowboy Bebop', kind: 'anime' })).map((m) => m.id)).toEqual(['3']);
    expect(fetch2).toHaveBeenCalledTimes(1);
  });

  it('échoue clairement sans client ou sans dossier de données, sans appel réseau', async () => {
    const fetch = fetchOf();
    await expect(new AnidbProvider({ dataDir: dir, fetch }).search({ title: 'x', kind: 'anime' })).rejects.toThrow(/configur/i);
    await expect(new AnidbProvider({ client: 'c', fetch }).search({ title: 'x', kind: 'anime' })).rejects.toThrow(/DATA_DIR|dossier/i);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('AnidbProvider.details (diagnostic)', () => {
  it('sans dump : absent, non bloqué', () => {
    expect(provider(fetchOf()).details()).toEqual({ dumpPresent: false, dumpMtime: null, blockedUntil: null, lastDownloadError: null });
  });

  it('DATA_DIR manquant : le dit', () => {
    expect(new AnidbProvider({ client: 'c' }).details()).toMatchObject({ dumpPresent: false, lastDownloadError: expect.stringMatching(/DATA_DIR/) });
  });

  it('dump présent : date du fichier', () => {
    seed(DUMP, 3 * HOUR);
    expect(provider(fetchOf()).details()).toMatchObject({ dumpPresent: true, dumpMtime: Math.floor(now - 3 * HOUR), blockedUntil: null });
  });

  it('téléchargement refusé : cause et blocage exposés (aussi après redémarrage), la cause remonte dans l’erreur de recherche', async () => {
    const fetch = fetchOf(() => gzResponse('', 403));
    const p = provider(fetch);
    await expect(p.search({ title: 'Cowboy Bebop', kind: 'anime' })).rejects.toThrow(/HTTP 403 sur anidb\.net/);
    expect(p.details()).toMatchObject({ dumpPresent: false, blockedUntil: now + 24 * HOUR, lastDownloadError: 'HTTP 403 sur anidb.net' });
    expect(provider(fetch).details()).toMatchObject({ blockedUntil: now + 24 * HOUR, lastDownloadError: 'HTTP 403 sur anidb.net' });
    expect(fetch).toHaveBeenCalledTimes(1); // aucun téléchargement de plus
    now += 25 * HOUR; // blocage échu : plus de blocage affiché
    expect(p.details().blockedUntil).toBeNull();
  });

  it('ancien format du fichier .failed (horodatage seul) toujours lu', () => {
    writeFileSync(`${file()}.failed`, String(now + HOUR));
    expect(provider(fetchOf()).details()).toMatchObject({ blockedUntil: now + HOUR, lastDownloadError: null });
  });
});
