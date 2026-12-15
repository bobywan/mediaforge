import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { MediaToolError, probeTracks, trackRemoval, type Track } from '../src/core/media/probe.js';
import { buildStripArgs, planStrip, stripQuebecAudio } from '../src/core/media/strip.js';
import { buildApp } from '../src/server/app.js';
import { ENCANTO_AUDIOS, ENCANTO_SUBS, makeMultiMkv } from './mkv.js';

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((b) => spawnSync(b, ['-version']).status === 0);

const t = (index: number, type: Track['type'], language: string | null, title: string | null, remove: Track['remove'] = null, isDefault = false): Track => ({ index, type, codec: 'x', language, title, default: isDefault, quebec: remove === 'vfq', remove });

describe('trackRemoval', () => {
  const tr = (type: string, language: string | null, title: string | null, extra: { ietf?: string | null; visualImpaired?: boolean } = {}) => trackRemoval({ type, language, title, ...extra });

  it('audio fr + titre québécois : vfq', () => {
    for (const title of ['Francais Canadien VFQ', 'Français (Québec)', 'Quebecois', 'VFQ', 'VFC', 'fr-CA', 'FR_CA 5.1']) expect(tr('audio', 'fre', title), title).toBe('vfq');
    expect(tr('audio', 'fr', 'VFQ')).toBe('vfq');
    expect(tr('audio', 'fra', 'VFQ')).toBe('vfq');
    expect(tr('audio', 'und', 'VFQ', { ietf: 'fr-CA' })).toBe('vfq');
  });

  it('sous-titres VFQ et « Français Forcé (VFQ) » : vfq', () => {
    expect(tr('subtitle', 'fre', 'Français (VFQ)')).toBe('vfq');
    expect(tr('subtitle', 'fre', 'Français Forcé (VFQ)')).toBe('vfq');
  });

  it('sous-titres fr suffixés « (CA) » : vfq ; « (FR) » gardés', () => {
    expect(tr('subtitle', 'fre', 'FPlayHD French Forced (CA)')).toBe('vfq');
    expect(tr('subtitle', 'fre', 'FPlayHD French Full (CA)')).toBe('vfq');
    expect(tr('subtitle', 'fre', 'FPlayHD French Full (FR)')).toBeNull();
  });

  it('VFF, TrueFrench, sous-titre sans titre, VO, langue seule : jamais retiré', () => {
    for (const title of ['French', 'TrueFrench', 'VFF', 'Français', 'Français Forcé (VFF)', null]) {
      expect(tr('audio', 'fre', title), String(title)).toBeNull();
      expect(tr('subtitle', 'fre', title), String(title)).toBeNull();
    }
    expect(tr('subtitle', 'fre', null, { ietf: 'fr-FR' })).toBeNull();
    expect(tr('subtitle', 'eng', 'English')).toBeNull();
    expect(tr('audio', 'eng', 'Canadian English')).toBeNull(); // « canad » sans langue française
    expect(tr('audio', null, 'VFQ')).toBeNull();
    expect(tr('video', 'fre', 'VFQ')).toBeNull();
  });

  it('audiodescription : disposition visual_impaired ou titre, quelle que soit la langue', () => {
    expect(tr('audio', 'eng', null, { visualImpaired: true })).toBe('ad');
    expect(tr('audio', 'eng', 'English AD')).toBe('ad');
    for (const title of ['Audio Description', 'audio-description', 'Audiodescription', 'Description audio', 'Français AD 5.1']) expect(tr('audio', 'fre', title), title).toBe('ad');
    expect(tr('audio', null, 'AD')).toBe('ad');
  });

  it('AD : majuscules seules, pas de faux positif ; sous-titres jamais « ad »', () => {
    for (const title of ['Mad Max', 'Adventure', 'ad', 'Dad', 'Bad']) expect(tr('audio', 'eng', title), title).toBeNull();
    expect(tr('subtitle', 'eng', 'English AD')).toBeNull();
    expect(tr('subtitle', 'eng', null, { visualImpaired: true })).toBeNull();
  });
});

describe('planStrip / buildStripArgs', () => {
  const tracks = [t(0, 'video', null, null), t(1, 'audio', 'eng', null), t(2, 'audio', 'fre', 'TrueFrench'), t(3, 'audio', 'fre', 'VFQ', 'vfq'), t(4, 'subtitle', 'fre', 'VFQ', 'vfq'), t(5, 'audio', 'eng', 'English AD', 'ad'), t(6, 'subtitle', 'fre', 'Français (VFF)')];

  it('retire audio VFQ, sous-titre VFQ et audiodescription, garde le reste', () => {
    const { removed, kept } = planStrip(tracks);
    expect(removed.map((x) => [x.index, x.remove])).toEqual([[3, 'vfq'], [4, 'vfq'], [5, 'ad']]);
    expect(kept.map((x) => x.index)).toEqual([0, 1, 2, 6]);
  });

  it('refuse le no-op', () => {
    expect(() => planStrip(tracks.filter((x) => !x.remove))).toThrowError(expect.objectContaining({ status: 422, noop: true }));
  });

  it('refuse si plus aucune piste audio ne resterait (VFQ seule, ou VFQ + audiodescription)', () => {
    expect(() => planStrip([t(0, 'video', null, null), t(1, 'audio', 'fre', 'VFQ', 'vfq')])).toThrowError(expect.objectContaining({ status: 422, noop: true }));
    expect(() => planStrip([t(0, 'video', null, null), t(1, 'audio', 'fre', 'VFQ', 'vfq'), t(2, 'audio', 'eng', 'English AD', 'ad'), t(3, 'subtitle', 'fre', 'VFQ', 'vfq')])).toThrowError(expect.objectContaining({ status: 422, noop: true }));
  });

  it('un -map -0:<idx> par piste retirée, copie sans réencodage, sans shell ni écrasement', () => {
    expect(buildStripArgs('/in.mkv', '/out.mkv', [3, 5])).toEqual(['-nostdin', '-hide_banner', '-v', 'error', '-n', '-i', '/in.mkv', '-map', '0', '-map', '-0:3', '-map', '-0:5', '-c', 'copy', '/out.mkv']);
    expect(buildStripArgs('/in.mkv', '/out.mkv', [3], true).slice(-3)).toEqual(['-disposition:a:0', 'default', '/out.mkv']);
  });
});

describe('ffprobe absent', () => {
  it('erreur typée 503, sans planter', async () => {
    vi.stubEnv('PATH', '/nonexistent');
    try {
      await expect(probeTracks('/x.mkv')).rejects.toMatchObject({ name: 'MediaToolError', status: 503 });
      await expect(probeTracks('/x.mkv')).rejects.toBeInstanceOf(MediaToolError);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

let tmp: string;
let root: string;
let app: FastifyInstance;

/** mkv de test : vidéo, audio eng, audio fre « VFF TrueFrench », audio fre « Francais Canadien VFQ », sous-titre fre. */
function makeMkv(file: string, withVfq = true): void {
  const srt = path.join(tmp, 'sub.srt');
  const args = ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=550:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=1', '-i', srt];
  const maps = ['-map', '0', '-map', '1', '-map', '2', ...(withVfq ? ['-map', '3'] : []), '-map', '4'];
  const meta = ['-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=fre', '-metadata:s:a:1', 'title=VFF TrueFrench', '-metadata:s:a:2', 'language=fre', '-metadata:s:a:2', 'title=Francais Canadien VFQ', '-metadata:s:s:0', 'language=fre', ...(withVfq ? ['-disposition:a:0', '0', '-disposition:a:2', 'default'] : [])];
  const res = spawnSync('ffmpeg', [...args, ...maps, '-c:v', 'mpeg4', '-c:a', 'aac', '-c:s', 'srt', ...meta, file]);
  if (res.status !== 0) throw new Error(`ffmpeg: ${res.stderr}`);
}

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'mf-media-'));
  root = path.join(tmp, 'media');
  await mkdir(path.join(root, 'Films'), { recursive: true });
  await writeFile(path.join(tmp, 'sub.srt'), '1\n00:00:00,000 --> 00:00:00,800\nHello\n');
  await writeFile(path.join(root, 'Films', 'notes.txt'), 'x');
  await writeFile(path.join(tmp, 'secret.mkv'), 'x');
  await symlink(path.join(tmp, 'secret.mkv'), path.join(root, 'evasion.mkv'));
  if (hasFfmpeg) {
    makeMkv(path.join(root, 'Films', 'Movie.mkv'));
    makeMkv(path.join(root, 'Films', 'NoVfq.mkv'), false);
    makeMkv(path.join(root, 'Films', 'Fresh.mkv'));
  }
  app = await buildApp({ config: loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '10' }) });
  // Les fichiers générés ci-dessus sont « récents » : ancienneté simulée sauf Fresh.mkv.
  const old = new Date(Date.now() - 3600_000);
  for (const f of ['Movie.mkv', 'NoVfq.mkv']) if (hasFfmpeg) await utimes(path.join(root, 'Films', f), old, old);
});
afterAll(async () => {
  await app.close();
  await rm(tmp, { recursive: true, force: true });
});

const get = (p: string) => app.inject({ method: 'GET', url: `/api/media/tracks?path=${encodeURIComponent(p)}` });
const strip = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/media/strip-quebec', payload });

describe('routes /api/media (sans ffmpeg)', () => {
  it('chemins invalides : 400', async () => {
    for (const p of ['../secret.mkv', '/etc/passwd', 'Films/../../secret.mkv', 'Films//x.mkv', 'evasion.mkv', 'Films/notes.txt', 'Films']) {
      expect((await get(p)).statusCode, p).toBe(400);
      expect((await strip({ path: p })).statusCode, p).toBe(400);
    }
    expect((await app.inject({ method: 'GET', url: '/api/media/tracks' })).statusCode).toBe(400);
    expect((await strip({})).statusCode).toBe(400);
    expect((await strip({ path: 'a.mkv', dryRun: 'oui' })).statusCode).toBe(400);
  });

  it('fichier absent : 404, sans chemin absolu dans le message', async () => {
    const res = await get('Films/absent.mkv');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).not.toContain(tmp);
  });
});

describe.skipIf(!hasFfmpeg)('ffmpeg réel', () => {
  it('probeTracks lit langues, titres et détecte la VFQ', async () => {
    const { sizeBytes, tracks } = await probeTracks(path.join(root, 'Films', 'Movie.mkv'));
    expect(sizeBytes).toBeGreaterThan(0);
    expect(tracks.map((x) => [x.type, x.language, x.title, x.quebec])).toEqual([
      ['video', null, null, false],
      ['audio', 'eng', null, false],
      ['audio', 'fre', 'VFF TrueFrench', false],
      ['audio', 'fre', 'Francais Canadien VFQ', true],
      ['subtitle', 'fre', null, false],
    ]);
  });

  it('GET /api/media/tracks', async () => {
    const res = await get('Films/Movie.mkv');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ path: 'Films/Movie.mkv', sizeBytes: expect.any(Number) });
    expect(res.json().tracks).toHaveLength(5);
  });

  it('fichier non lisible par ffprobe : 422', async () => {
    await writeFile(path.join(root, 'Films', 'junk.mkv'), 'pas une video');
    expect((await get('Films/junk.mkv')).statusCode).toBe(422);
  });

  it('dryRun ne touche à rien', async () => {
    const file = path.join(root, 'Films', 'Movie.mkv');
    const before = await stat(file);
    const res = await strip({ path: 'Films/Movie.mkv', dryRun: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ dryRun: true, bytesBefore: before.size, bytesAfter: null });
    expect(res.json().removed.map((x: Track) => x.index)).toEqual([3]);
    expect((await stat(file)).size).toBe(before.size);
    expect((await readdir(path.join(root, 'Films'))).filter((n) => n.includes('strip-tmp'))).toEqual([]);
  });

  it('no-op (aucune VFQ) : 422, fichier intact', async () => {
    const file = path.join(root, 'Films', 'NoVfq.mkv');
    const before = await stat(file);
    const res = await strip({ path: 'Films/NoVfq.mkv' });
    expect(res.statusCode).toBe(422);
    expect((await stat(file)).size).toBe(before.size);
  });

  it('fichier trop récent : 409, fichier intact', async () => {
    const res = await strip({ path: 'Films/Fresh.mkv' });
    expect(res.statusCode).toBe(409);
    expect((await probeTracks(path.join(root, 'Films', 'Fresh.mkv'))).tracks).toHaveLength(5);
  });

  it('remux réel : retire la VFQ, garde le reste, aucun temporaire', async () => {
    const file = path.join(root, 'Films', 'Movie.mkv');
    const res = await strip({ path: 'Films/Movie.mkv' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ dryRun: false, bytesAfter: expect.any(Number) });
    expect(body.removed.map((x: Track) => x.title)).toEqual(['Francais Canadien VFQ']);
    expect(body.kept).toHaveLength(4);
    const after = await probeTracks(file);
    expect(after.sizeBytes).toBe(body.bytesAfter);
    expect(after.tracks.map((x) => [x.type, x.language, x.title])).toEqual([
      ['video', null, null],
      ['audio', 'eng', null],
      ['audio', 'fre', 'VFF TrueFrench'],
      ['subtitle', 'fre', null],
    ]);
    expect(after.tracks.filter((x) => x.type === 'audio' && x.default)).toHaveLength(1); // la VFQ était « default » : une autre piste audio la remplace
    expect((await readdir(path.join(root, 'Films'))).filter((n) => n.includes('strip-tmp'))).toEqual([]);
    // Deuxième passage : plus rien à retirer.
    expect((await strip({ path: 'Films/Movie.mkv' })).statusCode).toBe(422);
  });

  it.each([['échoue (exit 1)', 1], ['produit un fichier invalide (exit 0)', 0]])('ffmpeg %s : original intact, temporaire supprimé', async (_label, code) => {
    const file = path.join(root, 'Films', 'Fresh.mkv');
    const before = await stat(file);
    const bin = path.join(tmp, `fakebin-${code}`);
    await mkdir(bin, { recursive: true });
    // Faux ffmpeg : écrit n'importe quoi dans le dernier argument (la sortie) puis sort avec `code`.
    await writeFile(path.join(bin, 'ffmpeg'), `#!/bin/sh\nfor last; do :; done\necho junk > "$last"\nexit ${code}\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    try {
      await expect(stripQuebecAudio(file)).rejects.toBeInstanceOf(MediaToolError);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await stat(file)).size).toBe(before.size);
    expect((await probeTracks(file)).tracks).toHaveLength(5);
    expect((await readdir(path.join(root, 'Films'))).filter((n) => n.includes('strip-tmp'))).toEqual([]);
  });
  it('fichier type Encanto : retire audio VFQ, sous-titres VFQ et audiodescription, garde VFF, VO et sous-titres VFF', async () => {
    const file = path.join(tmp, 'Encanto.mkv');
    await makeMultiMkv(file, ENCANTO_AUDIOS, ENCANTO_SUBS);
    const before = (await probeTracks(file)).tracks.filter((x) => x.type !== 'video');
    expect(before.map((x) => x.remove)).toEqual([null, 'vfq', null, 'ad', null, null, 'vfq', 'vfq']);
    const dry = await stripQuebecAudio(file, { dryRun: true });
    expect(dry.removed.map((x) => x.remove)).toEqual(['vfq', 'ad', 'vfq', 'vfq']);
    const res = await stripQuebecAudio(file);
    expect(res.removed.map((x) => x.title)).toEqual(['Français (VFQ)', null, 'Français Forcé (VFQ)', 'Français (VFQ)']);
    const after = await probeTracks(file);
    expect(after.tracks.filter((x) => x.type !== 'video').map((x) => [x.type, x.language, x.title])).toEqual([
      ['audio', 'fre', 'Français (VFF)'],
      ['audio', 'eng', 'English'],
      ['subtitle', 'fre', 'Français (VFF)'],
      ['subtitle', 'fre', 'Français Forcé (VFF)'],
    ]);
    expect(after.tracks.filter((x) => x.type === 'audio' && x.default)).toHaveLength(1); // l'audio par défaut (VFQ) est retiré : une autre piste le remplace
    expect(after.tracks.every((x) => !x.remove)).toBe(true);
    await expect(stripQuebecAudio(file)).rejects.toMatchObject({ status: 422, noop: true }); // idempotent
  });

  it('retrait qui supprimerait tous les audios (VFQ + audiodescription) : refusé, fichier intact', async () => {
    const file = path.join(tmp, 'OnlyVfqAd.mkv');
    await makeMultiMkv(file, [{ language: 'fre', title: 'VFQ' }, { language: 'eng', title: 'English AD' }], [{ language: 'fre', title: 'Français (VFQ)' }]);
    const before = await stat(file);
    await expect(stripQuebecAudio(file)).rejects.toMatchObject({ status: 422, noop: true });
    expect((await stat(file)).size).toBe(before.size);
    expect((await probeTracks(file)).tracks).toHaveLength(4);
  });
});
