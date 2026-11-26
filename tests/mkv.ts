import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Flux de test : `disposition` est passé tel quel à `-disposition:<type>:<n>` (ex. `default`, `visual_impaired`, `0`). */
export interface TrackSpec {
  language: string;
  title?: string;
  disposition?: string;
}

/** Réplique d'un vrai fichier : vidéo, N audios, N sous-titres (même `.srt` pour tous), avec langues, titres et dispositions donnés. */
export async function makeMultiMkv(file: string, audios: TrackSpec[], subs: TrackSpec[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const srt = `${file}.sub.srt`;
  await writeFile(srt, '1\n00:00:00,000 --> 00:00:00,800\nHello\n');
  const inputs = ['-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', ...audios.flatMap((_, i) => ['-f', 'lavfi', '-i', `sine=frequency=${440 + 110 * i}:duration=1`]), ...subs.flatMap(() => ['-i', srt])];
  const maps = Array.from({ length: 1 + audios.length + subs.length }, (_, i) => ['-map', String(i)]).flat();
  const meta = (kind: 'a' | 's', specs: TrackSpec[]) =>
    specs.flatMap((s, i) => [`-metadata:s:${kind}:${i}`, `language=${s.language}`, ...(s.title ? [`-metadata:s:${kind}:${i}`, `title=${s.title}`] : []), ...(s.disposition ? [`-disposition:${kind}:${i}`, s.disposition] : [])]);
  const res = spawnSync('ffmpeg', ['-y', '-v', 'error', ...inputs, ...maps, '-c:v', 'mpeg4', '-c:a', 'aac', '-c:s', 'srt', ...meta('a', audios), ...meta('s', subs), file]);
  if (res.status !== 0) throw new Error(`ffmpeg: ${res.stderr}`);
}

/** Cas « Encanto » : 3 audios (VFF, VFQ par défaut, VO) + 1 audiodescription (disposition seule, sans titre) + 4 sous-titres. */
export const ENCANTO_AUDIOS: TrackSpec[] = [
  { language: 'fre', title: 'Français (VFF)' },
  { language: 'fre', title: 'Français (VFQ)', disposition: 'default' },
  { language: 'eng', title: 'English' },
  { language: 'eng', disposition: 'visual_impaired' },
];
export const ENCANTO_SUBS: TrackSpec[] = [
  { language: 'fre', title: 'Français (VFF)' },
  { language: 'fre', title: 'Français Forcé (VFF)' },
  { language: 'fre', title: 'Français Forcé (VFQ)', disposition: 'default' },
  { language: 'fre', title: 'Français (VFQ)' },
];
