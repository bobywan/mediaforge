import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { LibraryIndex } from '../src/server/libraryIndex.js';

function setup() {
  const db = new DatabaseSync(':memory:');
  const index = new LibraryIndex(db);
  const add = (p: string, state: string, destination: string | null) =>
    db.prepare("INSERT INTO files (path, size, mtime, state, destination, fmt_hash) VALUES (?, 1, 1, ?, ?, 'f')").run(p, state, destination);
  const states = () =>
    Object.fromEntries((db.prepare('SELECT path, state FROM files ORDER BY path').all() as { path: string; state: string }[]).map((r) => [r.path, r.state]));
  return { db, index, add, states };
}

describe('LibraryIndex.markDuplicates : cas limites', () => {
  it('groupe de 3 avec un ok : le ok reste, les deux autres sont duplicate et se citent mutuellement', () => {
    const t = setup();
    t.add('a/A.mkv', 'to_rename', 'Films/Z (2020).mkv');
    t.add('b/B.mp4', 'ok', 'Films/Z (2020).mp4');
    t.add('c/C.avi', 'to_rename', 'FILMS/z (2020).avi');
    t.index.markDuplicates();
    expect(t.states()).toEqual({ 'a/A.mkv': 'duplicate', 'b/B.mp4': 'ok', 'c/C.avi': 'duplicate' });
    expect(t.index.list('duplicate', undefined, 10).items.map((i) => [i.source, i.duplicateOf])).toEqual([
      ['a/A.mkv', ['b/B.mp4', 'c/C.avi']],
      ['c/C.avi', ['a/A.mkv', 'b/B.mp4']],
    ]);
  });

  it('groupe de 3 sans ok : tous duplicate ; en retirer un laisse les deux autres duplicate, en retirer deux libère le dernier', () => {
    const t = setup();
    for (const p of ['a/A.mkv', 'b/B.mkv', 'c/C.mkv']) t.add(p, 'to_rename', 'Films/Z (2020).mkv');
    t.index.markDuplicates();
    expect(Object.values(t.states())).toEqual(['duplicate', 'duplicate', 'duplicate']);
    expect(t.index.purge(new Set(['b/B.mkv', 'c/C.mkv']))).toBe(1);
    expect(t.states()).toEqual({ 'b/B.mkv': 'duplicate', 'c/C.mkv': 'duplicate' });
    expect(t.index.purge(new Set(['c/C.mkv']))).toBe(1);
    expect(t.states()).toEqual({ 'c/C.mkv': 'pending' });
  });

  it('purger le ok d’un groupe : les duplicate restants se re-désignent sans ok (tous duplicate) puis sont libérés un à un', () => {
    const t = setup();
    t.add('a/A.mkv', 'ok', 'Films/Z (2020).mkv');
    t.add('b/B.mkv', 'to_rename', 'Films/Z (2020).mkv');
    t.add('c/C.mkv', 'to_rename', 'Films/Z (2020).mkv');
    t.index.markDuplicates();
    t.index.purge(new Set(['b/B.mkv', 'c/C.mkv']));
    expect(t.states()).toEqual({ 'b/B.mkv': 'duplicate', 'c/C.mkv': 'duplicate' });
  });

  it('un fichier ignoré ne revendique rien : il n’entre dans aucun groupe', () => {
    const t = setup();
    t.add('a/A.mkv', 'to_rename', 'Films/Z (2020).mkv');
    t.add('b/B.mkv', 'ignored', 'Films/Z (2020).mkv');
    t.index.markDuplicates();
    expect(t.states()).toEqual({ 'a/A.mkv': 'to_rename', 'b/B.mkv': 'ignored' });
  });

  it('forget d’un membre libère le survivant', () => {
    const t = setup();
    t.add('a/A.mkv', 'to_rename', 'Films/Z (2020).mkv');
    t.add('b/B.mkv', 'to_rename', 'Films/Z (2020).mkv');
    t.index.markDuplicates();
    t.index.forget(['a/A.mkv']);
    expect(t.states()).toEqual({ 'b/B.mkv': 'pending' });
  });

  it('une extension non vidéo ne se confond pas : "Z (2020).nfo" et "Z (2020).mkv" restent distincts', () => {
    const t = setup();
    t.add('a/A.mkv', 'to_rename', 'Films/Z (2020).mkv');
    t.add('b/B.mkv', 'to_rename', 'Films/Z (2020).nfo');
    t.index.markDuplicates();
    expect(t.states()).toEqual({ 'a/A.mkv': 'to_rename', 'b/B.mkv': 'to_rename' });
  });

  it('suffixe de disque : "- cd1" et "- cd2" restent distincts, mais deux "- cd1" sont des doublons', () => {
    const t = setup();
    t.add('a/1.mkv', 'to_rename', 'Films/Z (2020) - cd1.mkv');
    t.add('a/2.mkv', 'to_rename', 'Films/Z (2020) - cd2.mkv');
    t.add('b/1.mp4', 'to_rename', 'Films/Z (2020) - cd1.mp4');
    t.index.markDuplicates();
    expect(t.states()).toEqual({ 'a/1.mkv': 'duplicate', 'a/2.mkv': 'to_rename', 'b/1.mp4': 'duplicate' });
  });

  it('touch : un doublon inchangé (taille, date, format) reste duplicate ; modifié, il repasse pending', () => {
    const t = setup();
    t.add('a/A.mkv', 'to_rename', 'Films/Z (2020).mkv');
    t.add('b/B.mkv', 'to_rename', 'Films/Z (2020).mkv');
    t.index.markDuplicates();
    t.index.touch([{ path: 'a/A.mkv', size: 1, mtimeMs: 1 }, { path: 'b/B.mkv', size: 1, mtimeMs: 1 }] as never, 'f');
    expect(t.states()).toEqual({ 'a/A.mkv': 'duplicate', 'b/B.mkv': 'duplicate' });
    t.index.touch([{ path: 'a/A.mkv', size: 2, mtimeMs: 1 }] as never, 'f');
    expect(t.states()['a/A.mkv']).toBe('pending');
    t.index.markDuplicates();
    expect(t.states()['b/B.mkv']).toBe('pending'); // son groupe s'est dissous
  });
});

describe('LibraryIndex.groups', () => {
  it('regroupe par association, dossier commun, plus faible score ; ignorés et sans correspondance écartés', () => {
    const t = setup();
    const put = (p: string, state: string, m: object | null) =>
      t.db.prepare("INSERT INTO files (path, size, mtime, state, match_json, fmt_hash) VALUES (?, 1, 1, ?, ?, 'f')").run(p, state, m ? JSON.stringify(m) : null);
    const show = (score: number) => ({ provider: 'tmdb', id: '7', title: 'Perdus', year: 1965, score, type: 'series' });
    put('Series/Perdus/S1/a.mkv', 'ok', show(1));
    put('Series/Perdus/S2/b.mkv', 'to_rename', show(0.5));
    put('Films/Heat.mkv', 'ok', { provider: 'tmdb', id: '9', title: 'Heat', score: 0.9 });
    put('Films/x.mkv', 'ignored', show(1));
    put('Films/y.mkv', 'no_match', null);
    const g = t.index.groups().sort((a, b) => a.title.localeCompare(b.title));
    expect(g.map((x) => [x.title, x.files, x.lowest, x.folder])).toEqual([['Heat', 1, 0.9, 'Films'], ['Perdus', 2, 0.5, 'Series/Perdus']]);
    expect(g[1]!.states).toEqual({ ok: 1, to_rename: 1 });
    expect(t.index.groupFiles('tmdb', '7')).toEqual(['Series/Perdus/S1/a.mkv', 'Series/Perdus/S2/b.mkv']);
  });
});

describe('LibraryIndex.setChoice', () => {
  it('remplace le verdict d’un fichier déjà vérifié, mais pas celui d’un fichier ignoré', () => {
    const t = setup();
    t.add('a/A.mkv', 'to_rename', 'a/Ancien - 1x01.mkv');
    t.add('b/B.mkv', 'ignored', null);
    const match = { provider: 'tmdb' as const, id: 'x9', title: 'Autre', score: 1 };
    t.index.setChoice(new Map([
      ['a/A.mkv', { state: 'to_rename' as const, destination: 'a/Autre - 1x01.mkv', match }],
      ['b/B.mkv', { state: 'to_rename' as const, destination: 'b/Autre - 1x02.mkv', match }],
    ]));
    expect(t.index.list('to_rename', undefined, 10).items.map((i) => [i.source, i.destination, i.match?.title])).toEqual([['a/A.mkv', 'a/Autre - 1x01.mkv', 'Autre']]);
    expect(t.states()['b/B.mkv']).toBe('ignored');
  });
});
