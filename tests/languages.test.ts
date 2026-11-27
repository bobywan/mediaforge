import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaMatch, MetadataProvider } from '../src/api/provider.js';
import { ProviderRegistry } from '../src/api/registry.js';
import { loadConfig } from '../src/config/env.js';
import { DETECTION_VERSION, probeTracks, trackRemoval } from '../src/core/media/probe.js';
import { stripQuebecAudio } from '../src/core/media/strip.js';
import { AnalysisJob } from '../src/server/analysisJob.js';
import { buildApp } from '../src/server/app.js';
import { originalLanguageOf, resolveOriginalLanguage } from '../src/server/matchService.js';
import { ProbeCache } from '../src/server/probeCache.js';
import { makeMultiMkv } from './mkv.js';

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((b) => spawnSync(b, ['-version']).status === 0);

const tr = (type: string, language: string | null, title: string | null, vo: string | null, extra: { ietf?: string | null; visualImpaired?: boolean } = {}) => trackRemoval({ type, language, title, ...extra }, vo);

describe('trackRemoval : autres langues que la VO et le français', () => {
  it('VO anglaise : garde en + fr, retire es, de, fr-CA (audio et sous-titres)', () => {
    for (const type of ['audio', 'subtitle']) {
      expect(tr(type, 'eng', null, 'en'), type).toBeNull();
      expect(tr(type, 'fre', 'Français', 'en'), type).toBeNull();
      expect(tr(type, 'spa', null, 'en'), type).toBe('lang');
      expect(tr(type, 'ger', null, 'en'), type).toBe('lang');
      expect(tr(type, 'fre', null, 'en', { ietf: 'fr-CA' }), type).toBe('vfq');
      expect(tr(type, 'fre', 'Français (VFQ)', 'en'), type).toBe('vfq');
    }
  });

  it('VO française : seul le français est gardé', () => {
    expect(tr('audio', 'fre', 'VFF', 'fr')).toBeNull();
    expect(tr('audio', 'eng', null, 'fr')).toBe('lang');
    expect(tr('subtitle', 'jpn', null, 'fr')).toBe('lang');
  });

  it('codes ISO 639-2 et 639-1 équivalents ; langue hors table comparée telle quelle', () => {
    expect(tr('audio', 'jpn', null, 'ja')).toBeNull();
    expect(tr('audio', 'ja', null, 'ja')).toBeNull();
    expect(tr('audio', 'chi', null, 'zh')).toBeNull();
    expect(tr('audio', 'zho', null, 'cn')).toBeNull();
    expect(tr('audio', 'dut', null, 'nl')).toBeNull();
    expect(tr('audio', 'DEU', null, 'en')).toBe('lang');
    expect(tr('audio', 'xyz', null, 'xyz')).toBeNull();
    expect(tr('audio', 'xyz', null, 'en')).toBe('lang');
  });

  it('VO inconnue : aucun retrait par langue (VFQ et audiodescription restent retirés)', () => {
    expect(tr('audio', 'spa', null, null)).toBeNull();
    expect(trackRemoval({ type: 'audio', language: 'spa', title: null })).toBeNull();
    expect(tr('audio', 'fre', 'VFQ', null)).toBe('vfq');
    expect(tr('audio', 'spa', 'AD', null)).toBe('ad');
  });

  it('langue absente ou indéterminée : conservée ; audiodescription retirée même dans la VO', () => {
    for (const language of [null, '', 'und', 'mis', 'zxx']) expect(tr('audio', language, null, 'en'), String(language)).toBeNull();
    expect(tr('audio', 'eng', 'English AD', 'en')).toBe('ad');
    expect(tr('audio', 'spa', null, 'en', { visualImpaired: true })).toBe('ad');
    expect(tr('video', 'spa', null, 'en')).toBeNull();
  });
});

describe('VO du match', () => {
  const m = (originalLanguage?: string): MediaMatch => ({ provider: 'tmdb', id: '1', title: 'x', type: 'movie', ...(originalLanguage ? { originalLanguage } : {}) });

  it('premier match qui porte une langue ; null sinon', () => {
    expect(originalLanguageOf([m(), m('ja'), m('en')])).toBe('ja');
    expect(originalLanguageOf([m()])).toBeNull();
    expect(originalLanguageOf([])).toBeNull();
  });

  it('resolveOriginalLanguage : nom du fichier, null si aucun match ou recherche en échec', async () => {
    const provider = (search: MetadataProvider['search']): MetadataProvider => ({ id: 'tmdb', label: 'TMDb', isConfigured: () => true, supports: () => true, search });
    const warn: object[] = [];
    const log = { warn: (o: object) => void warn.push(o) };
    expect(await resolveOriginalLanguage(new ProviderRegistry([provider(async (q) => [{ ...m('ko'), title: q.title }])]), 'Films/Parasite.2019.mkv', log)).toBe('ko');
    expect(await resolveOriginalLanguage(new ProviderRegistry([provider(async () => [])]), 'Parasite.2019.mkv')).toBeNull();
    expect(await resolveOriginalLanguage({ searchAutoDetailed: async () => Promise.reject(new Error('boom')) } as unknown as ProviderRegistry, 'Parasite.2019.mkv', log)).toBeNull();
    expect(warn).toHaveLength(1);
  });
});

describe('loadConfig : STRIP_OTHER_LANGUAGES', () => {
  it('vaut true par défaut, y compris vide ; false le coupe ; refuse le reste', () => {
    expect(loadConfig({}).stripOtherLanguages).toBe(true);
    expect(loadConfig({ STRIP_OTHER_LANGUAGES: '' }).stripOtherLanguages).toBe(true);
    expect(loadConfig({ STRIP_OTHER_LANGUAGES: 'false' }).stripOtherLanguages).toBe(false);
    expect(() => loadConfig({ STRIP_OTHER_LANGUAGES: 'non' })).toThrow(/STRIP_OTHER_LANGUAGES/);
  });
});

describe('ProbeCache : table d’avant la colonne original_language', () => {
  it('migrée sans erreur (idempotente) ; ses lignes de l’ancienne version ne sont plus lues', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE probes (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, vfq_tracks INTEGER NOT NULL, detection INTEGER NOT NULL DEFAULT 1)');
    db.prepare("INSERT INTO probes VALUES ('A.mkv', 1, 1, 2, ?)").run(DETECTION_VERSION - 1);
    new ProbeCache(db);
    new ProbeCache(db);
    expect(db.prepare("SELECT vfq_tracks, original_language FROM probes WHERE path = 'A.mkv'").get()).toMatchObject({ vfq_tracks: 2, original_language: '' });
  });
});

describe.skipIf(!hasFfmpeg)('fichier multilingue (ffmpeg)', () => {
  let tmp: string;
  const AUDIOS = [{ language: 'eng', title: 'English' }, { language: 'fre', title: 'Français (VFF)' }, { language: 'spa' }, { language: 'ger' }, { language: 'fre', title: 'Français (VFQ)' }];
  const SUBS = [{ language: 'eng' }, { language: 'spa' }, { language: 'fre' }];
  const file = (n: string) => path.join(tmp, n);
  const provider = (originalLanguage?: string): MetadataProvider => ({
    id: 'tmdb',
    label: 'TMDb',
    isConfigured: () => true,
    supports: () => true,
    search: async (q) => [{ provider: 'tmdb', id: '1', title: q.title, type: 'movie', ...(originalLanguage ? { originalLanguage } : {}) }],
  });

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), 'mf-lang-'));
    await makeMultiMkv(file('Film.2020.mkv'), AUDIOS, SUBS);
  });
  afterAll(() => rm(tmp, { recursive: true, force: true }));

  const labels = async (f: string, vo: string | null) => (await probeTracks(f, vo)).tracks.filter((t) => t.remove).map((t) => `${t.type}:${t.language}:${t.remove}`);

  it('probeTracks : VO en retire es, de, VFQ ; VO inconnue seulement la VFQ', async () => {
    expect(await labels(file('Film.2020.mkv'), 'en')).toEqual(['audio:spa:lang', 'audio:ger:lang', 'audio:fre:vfq', 'subtitle:spa:lang']);
    expect(await labels(file('Film.2020.mkv'), null)).toEqual(['audio:fre:vfq']);
  });

  it('VO fr : l’audio anglais n’est plus gardé mais le français l’est', async () => {
    expect((await probeTracks(file('Film.2020.mkv'), 'fr')).tracks.filter((t) => t.type === 'audio').map((t) => t.remove)).toEqual(['lang', null, 'lang', 'lang', 'vfq']);
  });

  it('cache : un changement de VO invalide la ligne', async () => {
    const f = file('Film.2020.mkv');
    const { size, mtimeMs } = await stat(f);
    const probes = new ProbeCache();
    expect(await probes.vfqTracks('Film.2020.mkv', f, size, mtimeMs, 'en')).toBe(4);
    expect(await probes.vfqTracks('Film.2020.mkv', f, size, mtimeMs, null)).toBe(1);
    expect(await probes.vfqTracks('Film.2020.mkv', f, size, mtimeMs, 'en')).toBe(4);
  });

  it('analyse : la VO vient du match, expose originalLanguage et compte toutes les raisons', async () => {
    const run = async (p: MetadataProvider, stripOtherLanguages = true) => {
      const job = new AnalysisJob(new ProviderRegistry([p]), { mediaRoot: tmp, maxScanDepth: 3, stripOtherLanguages }, { warn: () => {} }, new ProbeCache());
      job.start({ dir: '' });
      await job.idle();
      return job.snapshot(0).items[0];
    };
    expect(await run(provider('en'))).toMatchObject({ originalLanguage: 'en', vfq: true, vfqTracks: 4 });
    expect(await run(provider())).toMatchObject({ originalLanguage: null, vfq: true, vfqTracks: 1 });
    expect(await run(provider('en'), false)).toMatchObject({ originalLanguage: null, vfqTracks: 1 });
  });

  it('retrait : garde en + fr (VFF) et leurs sous-titres ; idempotent', async () => {
    const f = file('Strip.mkv');
    await makeMultiMkv(f, AUDIOS, SUBS);
    const res = await stripQuebecAudio(f, { originalLanguage: 'en' });
    expect(res.removed.map((t) => t.remove)).toEqual(['lang', 'lang', 'vfq', 'lang']);
    expect((await probeTracks(f)).tracks.filter((t) => t.type !== 'video').map((t) => `${t.type}:${t.language}`)).toEqual(['audio:eng', 'audio:fre', 'subtitle:eng', 'subtitle:fre']);
    await expect(stripQuebecAudio(f, { originalLanguage: 'en' })).rejects.toMatchObject({ status: 422, noop: true });
  });

  it('routes : /tracks expose originalLanguage et applique la règle ; STRIP_OTHER_LANGUAGES=false la coupe', async () => {
    const config = (extra: Record<string, string> = {}) => loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: tmp, SCAN_MIN_AGE_MINUTES: '0', ...extra });
    const url = '/api/media/tracks?path=Film.2020.mkv';
    const on = await buildApp({ config: config(), registry: new ProviderRegistry([provider('en')]) });
    const body = (await on.inject({ method: 'GET', url })).json();
    expect(body.originalLanguage).toBe('en');
    expect(body.tracks.filter((t: { remove: string | null }) => t.remove === 'lang')).toHaveLength(3);
    const dry = (await on.inject({ method: 'POST', url: '/api/media/strip-quebec', payload: { path: 'Film.2020.mkv', dryRun: true } })).json();
    expect(dry.removed).toHaveLength(4);
    await on.close();
    const off = await buildApp({ config: config({ STRIP_OTHER_LANGUAGES: 'false' }), registry: new ProviderRegistry([provider('en')]) });
    const offBody = (await off.inject({ method: 'GET', url })).json();
    expect(offBody.originalLanguage).toBeNull();
    expect(offBody.tracks.some((t: { remove: string | null }) => t.remove === 'lang')).toBe(false);
    await off.close();
  });
});
