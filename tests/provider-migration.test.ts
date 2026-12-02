import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { LibraryIndex } from '../src/server/libraryIndex.js';

it('OMDb et AniDB retirés : leurs lignes repassent pending à l’ouverture, les autres restent intactes', () => {
  const db = new DatabaseSync(':memory:');
  new LibraryIndex(db);
  const add = (path: string, state: string, provider: string) =>
    db
      .prepare("INSERT INTO files (path, size, mtime, state, destination, match_json, message) VALUES (?, 1, 1, ?, 'S/X.mkv', ?, 'm')")
      .run(path, state, JSON.stringify({ provider, id: '1', title: 'X', type: 'series' }));
  add('a.mkv', 'ok', 'anidb');
  add('b.mkv', 'to_rename', 'omdb');
  add('c.mkv', 'ignored', 'anidb');
  add('d.mkv', 'ok', 'tmdb');

  new LibraryIndex(db);

  const rows = db.prepare('SELECT path, state, destination, match_json AS m, message FROM files ORDER BY path').all();
  expect(rows).toEqual([
    { path: 'a.mkv', state: 'pending', destination: null, m: null, message: null },
    { path: 'b.mkv', state: 'pending', destination: null, m: null, message: null },
    { path: 'c.mkv', state: 'ignored', destination: 'S/X.mkv', m: expect.stringContaining('anidb'), message: 'm' },
    { path: 'd.mkv', state: 'ok', destination: 'S/X.mkv', m: expect.stringContaining('tmdb'), message: 'm' },
  ]);
});
