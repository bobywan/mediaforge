import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { isQuebecFrench, MediaToolError, probeTracks, type Track } from '../src/core/media/probe.js';
import { buildStripArgs, planStrip, stripQuebecAudio } from '../src/core/media/strip.js';
import { buildApp } from '../src/server/app.js';

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((b) => spawnSync(b, ['-version']).status === 0);

const t = (index: number, type: Track['type'], language: string | null, title: string | null, quebec = false): Track => ({ index, type, codec: 'x', language, title, default: false, quebec });

describe('isQuebecFrench', () => {
  it('piste fr + titre québécois : vrai', () => {
    for (const title of ['Francais Canadien VFQ', 'Français (Québec)', 'Quebecois', 'VFQ', 'VFC', 'fr-CA', 'FR_CA 5.1']) {
      expect(isQuebecFrench({ type: 'audio', language: 'fre', title })).toBe(true);
    }
    expect(isQuebecFrench({ type: 'audio', language: 'fr', title: 'VFQ' })).toBe(true);
    expect(isQuebecFrench({ type: 'audio', language: 'fra', title: 'VFQ' })).toBe(true);
    expect(isQuebecFrench({ type: 'audio', language: 'und', title: 'VFQ', ietf: 'fr-CA' })).toBe(true);
  });

  it('TrueFrench, VFF, titre vide ou langue seule : jamais retiré', () => {
    for (const title of ['French', 'TrueFrench', 'VFF', 'Français', null]) {
      expect(isQuebecFrench({ type: 'audio', language: 'fre', title })).toBe(false);
    }
    expect(isQuebecFrench({ type: 'audio', language: 'fre', title: null, ietf: 'fr-FR' })).toBe(false);
  });

  it('autre langue ou piste non audio : faux', () => {
    expect(isQuebecFrench({ type: 'audio', language: 'eng', title: 'Canadian English' })).toBe(false);
    expect(isQuebecFrench({ type: 'audio', language: null, title: 'VFQ' })).toBe(false);
    expect(isQuebecFrench({ type: 'subtitle', language: 'fre', title: 'Québec VFQ' })).toBe(false);
    expect(isQuebecFrench({ type: 'video', language: 'fre', title: 'VFQ' })).toBe(false);
  });
});

describe('planStrip / buildStripArgs', () => {
  const tracks = [t(0, 'video', null, null), t(1, 'audio', 'eng', null), t(2, 'audio', 'fre', 'TrueFrench'), t(3, 'audio', 'fre', 'VFQ', true), t(4, 'subtitle', 'fre', 'VFQ')];

  it('retire seulement les pistes quebec et garde le reste', () => {
    const { removed, kept } = planStrip(tracks);
    expect(removed.map((x) => x.index)).toEqual([3]);
    expect(kept.map((x) => x.index)).toEqual([0, 1, 2, 4]);
  });

  it('refuse le no-op', () => {
    expect(() => planStrip(tracks.filter((x) => !x.quebec))).toThrowError(expect.objectContaining({ status: 422 }));
  });

  it('refuse si plus aucune piste audio ne resterait', () => {
    expect(() => planStrip([t(0, 'video', null, null), t(1, 'audio', 'fre', 'VFQ', true)])).toThrowError(expect.objectContaining({ status: 422 }));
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
});
